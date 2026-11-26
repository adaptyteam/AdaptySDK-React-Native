import SwiftUI
import UIKit
import AdaptyUI
import AdaptyUIBuilder

// POC: custom elements of an embedded flow rendered by React Native.
//
// Every SwiftUI container the resolver produces owns one instance record. Attached instances are
// announced to JS with `flow_view_custom_element_state`; JS renders one
// <View nativeID="adapty-custom-element:<instance_id>:<attach_seq>:<revision>"> per attached instance as a child of
// the AdaptyFlowView host, and AdaptyFlowComponentView hands it to `AdaptyCustomElementSlots` instead of mounting it.
// The fourth segment is the revision of the record the slot renders (applied-offer marker).

private let stateEvent = "flow_view_custom_element_state"
private let slotPrefix = "adapty-custom-element"
/// Published revisions whose offers are kept to resolve a slot marker
private let offerHistoryLimit = 16
/// Element messages held per instance until the slot bind
private let pendingSendLimit = 16
private let pendingSendTimeout: DispatchTimeInterval = .seconds(2)

/// Debug-level telemetry; the message is built only when the level is enabled
@MainActor
private func telemetry(_ event: String, _ fields: @autoclosure () -> [String: Any]) {
    Log.customElements.debug("\(event) \(AdaptyCustomElementInstance.json(fields()))")
}

/// One-shot display-frame callbacks shared by all instances
@MainActor
private final class AdaptyCustomElementFrameClock: NSObject {
    static let shared = AdaptyCustomElementFrameClock()
    private var link: CADisplayLink?
    private var callbacks: [() -> Void] = []

    func onNextFrame(_ callback: @escaping () -> Void) {
        callbacks.append(callback)
        guard link == nil else { return }
        let displayLink = CADisplayLink(target: self, selector: #selector(tick(_:)))
        link = displayLink
        displayLink.add(to: .main, forMode: .common)
    }

    @objc private func tick(_ sender: CADisplayLink) {
        sender.invalidate()
        link = nil
        let batch = callbacks
        callbacks = []
        batch.forEach { $0() }
    }
}

/// Custom element state of one native flow view (one JS configuration id).
@MainActor
final class AdaptyCustomElementHost {
    let viewId: String
    let types: Set<String>
    private(set) var isClosed = false
    /// Flow view width in points; 0 = unknown
    private(set) var width: CGFloat = 0
    /// Attached instances only
    private var attached: [String: AdaptyCustomElementInstance] = [:]

    init(viewId: String, types: Set<String>) {
        self.viewId = viewId
        self.types = types
    }

    /// Seeded at setup and reported on every layout of the flow view
    func updateWidth(_ width: CGFloat) {
        guard self.width != width else { return }
        self.width = width
        Array(attached.values).forEach { $0.hostWidthChanged() }
    }

    /// A Fabric transaction of the host's surface has completed
    func didMount() {
        Array(attached.values).forEach { $0.sampleMountedSlot() }
    }

    func register(_ instance: AdaptyCustomElementInstance) {
        guard !isClosed else { return }
        attached[instance.instanceId] = instance
    }

    func unregister(_ instance: AdaptyCustomElementInstance) {
        guard attached[instance.instanceId] === instance else { return }
        attached[instance.instanceId] = nil
    }

    func attachedInstance(_ instanceId: String) -> AdaptyCustomElementInstance? {
        isClosed ? nil : attached[instanceId]
    }

    /// Records and cursor taken together; pending changes are emitted first so no record is older than its revision
    func syncPayload() -> [String: Any] {
        guard !isClosed else { return AdaptyCustomElementSlots.emptySyncPayload() }
        Array(attached.values).forEach { $0.flush(.sync) }
        let records = attached.values
            .sorted { $0.revision < $1.revision }
            .map { $0.record() }
        return ["records": records, "cursor": AdaptyCustomElementSlots.cursor]
    }

    /// Held instances emit `attached: false` first, then the host closes so late callbacks and re-attaches
    /// cannot register anything. Held sends are settled only once the host is closed
    func close() {
        guard !isClosed else { return }
        let instances = attached.values.sorted { $0.revision < $1.revision }
        instances.forEach { $0.endAttachment() }
        isClosed = true
        attached.removeAll()
        instances.forEach { $0.hostDidClose() }
        instances.forEach { $0.failPendingSends() }
    }
}

/// Instance record of one container: created in `makeUIView`, ended in `dismantleUIView`.
@MainActor
final class AdaptyCustomElementInstance {
    enum OfferState: String {
        /// No selection since this attach
        case unknown
        /// Every selection since this attach offered zero width
        case bootstrap
        /// A positive finite or an unbounded offer was selected
        case selected
    }

    enum Publication: String {
        case attach, detach, deferred, sync
    }

    let host: AdaptyCustomElementHost
    let instanceId: String
    let customId: String
    let customType: String
    private let layout: AdaptyCustomElementLayout
    private weak var container: AdaptyCustomElementContainerView?

    private var context: AdaptyUICustomElementContext?
    private var snapshot: [String: Any]?
    private var snapshotJSON: String?
    private var direction = "ltr"

    private var offerState = OfferState.unknown
    /// Latest raw offer in points; nil = unbounded or none
    private var rawOffer: CGFloat?
    private var proposedHeight: CGFloat?
    /// Latest selection of an unknown attach made while the host width is unknown or zero
    private var pendingSelection: Selection?

    private var publishedState = OfferState.unknown
    /// Published limit in points; nil = unbounded or none
    private var publishedLimit: CGFloat?
    private var publishedHeight: CGFloat?
    private var publishedRecord: [String: Any] = [:]
    private var offerHistory: [(revision: Int, raw: CGFloat?, limit: CGFloat?)] = []
    private var publications: [String: Int] = [:]
    /// Offers of the last `self` selections, for the feedback detector
    private var selfSelections: [String] = []

    private(set) var attached = false
    private(set) var attachSeq = 0
    private(set) var revision = 0
    private var ended = false

    private var slot: UIView?
    /// Bumped on every bind and unbind so deferred sample writes of an earlier bind are dropped
    private var bindSeq = 0
    /// Bumped on every changed sample so only the newest deferred write of a bind is applied
    private var sampleSeq = 0
    private var sampledSize: CGSize?
    private var sampledMarker: Int?

    /// Snapshot or direction changed since the last publication
    private var contentDirty = false
    private var dirty = false
    private var emitScheduled = false

    /// A send issued before the slot bind; removed once, then settled once
    private struct PendingSend {
        let id: Int
        let arguments: [String: any Sendable]
        let attachSeq: Int
        let completion: (Bool) -> Void
        /// Monotonic
        let deadline: DispatchTime
    }

    private var pendingSends: [PendingSend] = []
    private var pendingSendCounter = 0
    /// Set while held sends are dispatched, so a re-entrant send queues behind them
    private var draining = false

    init(
        host: AdaptyCustomElementHost,
        customId: String,
        customType: String,
        container: AdaptyCustomElementContainerView,
        layout: AdaptyCustomElementLayout
    ) {
        self.host = host
        instanceId = AdaptyCustomElementSlots.makeInstanceId()
        self.customId = customId
        self.customType = customType
        self.container = container
        self.layout = layout
        layout.instance = self
    }

    func update(context: AdaptyUICustomElementContext) {
        guard !ended, !host.isClosed else { return }
        self.context = context
        let snapshot = Self.snapshot(context)
        let json = Self.json(snapshot)
        guard json != snapshotJSON else { return }
        self.snapshot = snapshot
        snapshotJSON = json
        contentDirty = true
        scheduleEmit()
    }

    func updateDirection(_ value: LayoutDirection) {
        let next = value == .rightToLeft ? "rtl" : "ltr"
        guard direction != next else { return }
        direction = next
        contentDirty = true
        scheduleEmit()
    }

    func windowChanged(hasWindow: Bool) {
        if hasWindow { attach() } else { detach() }
    }

    func end() {
        endAttachment()
        ended = true
        context = nil
        failPendingSends()
    }

    /// The host settles held sends after this
    func hostDidClose() {
        attached = false
        unbindSlot()
        context = nil
    }

    // MARK: Offer

    private var scale: CGFloat { max(1, container?.traitCollection.displayScale ?? 1) }
    /// Host width in physical pixels, rounded down; 0 = unknown
    private var hostPixels: CGFloat { (host.width * scale).rounded(.down) }

    /// Rule 1: `min(raw offer, host width)` in physical pixels; valid only while the host width is known
    private var limit: CGFloat? {
        rawOffer.map { min(($0 * scale).rounded(), hostPixels) / scale }
    }

    /// Host ceiling of rule 4 for a finite proposal, in the pixel policy of rule 1
    func hostCeiling(forProposal width: CGFloat) -> CGFloat {
        let pixels = (width * scale).rounded()
        return (hostPixels > 0 ? min(pixels, hostPixels) : pixels) / scale
    }

    /// One definitive selection: the width is nil for unbounded
    private struct Selection {
        let width: CGFloat?
        let height: CGFloat?
    }

    /// Selects the offer from a placement of the sizing layout; the proposal is the target width
    @available(iOS 16.0, *)
    func place(_ proposal: ProposedViewSize) {
        guard attached else { return }
        let selection = Selection(
            width: proposal.width.flatMap { $0.isFinite ? $0 : nil },
            height: proposal.height.flatMap { $0.isFinite ? $0 : nil }
        )
        let source = layout.consumeSelectionSource()
        // A fresh attach stays unknown until the host width is positive; the latest selection waits for it
        guard offerState != .unknown || hostPixels > 0 else {
            pendingSelection = selection
            telemetry("offer_pending", traceFields([
                "pending": selection.width.map { $0 as Any } ?? NSNull(), "source": source.rawValue,
            ]))
            scheduleEmit()
            return
        }
        pendingSelection = nil
        if select(selection, source: source) { scheduleEmit() }
    }

    /// Applies a selection to the offer state; true when state or raw offer changed
    private func select(_ selection: Selection, source: AdaptyCustomElementLayout.SelectionSource?) -> Bool {
        let width = selection.width
        let previousState = offerState
        let previousRaw = rawOffer
        // Zero offer: below one physical pixel; a mounted slot keeps its bound through a collapse
        if let width, width * scale < 1 - 0.00001 {
            guard offerState == .unknown else { return false }
            offerState = .bootstrap
            rawOffer = nil
        } else {
            offerState = .selected
            rawOffer = width
        }
        if let source { detectFeedback(width, source: source) }
        proposedHeight = selection.height
        guard previousState != offerState || previousRaw != rawOffer else { return false }
        telemetry("offer", traceFields([
            "previous_state": previousState.rawValue, "source": source?.rawValue ?? "pending",
        ]))
        return true
    }

    /// Reports when the last six `self` selections alternate between the same two offers
    private func detectFeedback(_ width: CGFloat?, source: AdaptyCustomElementLayout.SelectionSource) {
        guard source == .own else {
            selfSelections.removeAll()
            return
        }
        selfSelections.append(width.map { "\($0)" } ?? "nil")
        if selfSelections.count > 6 { selfSelections.removeFirst() }
        guard selfSelections.count == 6, selfSelections[0] != selfSelections[1],
              (2 ..< 6).allSatisfy({ selfSelections[$0] == selfSelections[$0 % 2] }) else { return }
        telemetry("feedback_loop", traceFields(["sequence": selfSelections]))
    }

    func hostWidthChanged() {
        layout.invalidate(.hostWidth)
        scheduleEmit()
    }

    private func resetOffer() {
        offerState = .unknown
        pendingSelection = nil
        rawOffer = nil
        proposedHeight = nil
        offerHistory.removeAll()
        selfSelections.removeAll()
    }

    // MARK: Attach / detach

    private func attach() {
        guard !ended, !attached, !host.isClosed else { return }
        resetOffer()
        attached = true
        attachSeq += 1
        host.register(self)
        emit(.attach)
        layout.invalidate(.attach)
        // Sends of an earlier attach, settled after the transition
        failPendingSends()
    }

    func detach() {
        endAttachment()
        // Settled after the transition: a completion may start a new attach
        failPendingSends()
    }

    /// Detach without settling held sends; the caller settles them once its transition is complete
    func endAttachment() {
        guard attached else { return }
        attached = false
        resetOffer()
        unbindSlot()
        host.unregister(self)
        emit(.detach)
    }

    // MARK: Slot

    func bind(slot: UIView, attachSeq: Int) -> Bool {
        guard attached, !host.isClosed, attachSeq == self.attachSeq, let container else { return false }
        if self.slot !== slot {
            unbindSlot()
            self.slot = slot
            bindSeq += 1
            container.addSubview(slot)
            container.slot = slot
            telemetry("bind", traceFields([:]))
        }
        flushPendingSends()
        return true
    }

    /// Reads frame and marker of the bound slot after a Fabric transaction; the only source of stored geometry
    func sampleMountedSlot() {
        guard let slot else { return }
        let marker = Self.marker(of: slot, instanceId: instanceId, attachSeq: attachSeq)
        let size = slot.bounds.size
        guard marker != sampledMarker || size != sampledSize else { return }
        sampledMarker = marker
        sampledSize = size
        sampleSeq += 1
        let sample = sampleSeq
        let bind = bindSeq
        // A marker outside the window or absent is unconfirmed: geometry only
        let entry = marker.flatMap { revision in offerHistory.first { $0.revision == revision } }
        let confirmsIdeal = entry.map { $0.limit == nil } ?? false
        // Leave the mounting transaction before publishing to SwiftUI
        DispatchQueue.main.async { [weak self, weak slot] in
            guard let self, let slot, self.isBound(slot, bindSeq: bind), self.sampleSeq == sample else { return }
            let ideal = confirmsIdeal ? size.width : self.layout.idealWidth
            // A marker-only change (same size, same ideal width) is stored and re-runs nothing
            let changed = self.layout.slotSize != size || self.layout.idealWidth != ideal
            self.layout.slotSize = size
            self.layout.slotRevision = marker
            self.layout.idealWidth = ideal
            telemetry("slot_frame", self.traceFields([
                "marker": marker.map { $0 as Any } ?? NSNull(), "confirmed": entry != nil,
                "confirms_ideal": confirmsIdeal, "w": size.width, "h": size.height, "changed": changed,
            ]))
            if changed { self.layout.invalidate(.slotFrame) }
        }
    }

    /// Fourth segment of the slot `nativeID` when it names this binding
    private static func marker(of slot: UIView, instanceId: String, attachSeq: Int) -> Int? {
        let selector = NSSelectorFromString("nativeId")
        guard slot.responds(to: selector), let nativeId = slot.value(forKey: "nativeId") as? String else { return nil }
        let parts = nativeId.split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count == 4, parts[0] == slotPrefix, parts[1] == instanceId,
              Int(parts[2]) == attachSeq else { return nil }
        return Int(parts[3])
    }

    /// Unbinds only this exact child
    func unbind(slot: UIView) {
        guard self.slot === slot else { return }
        unbindSlot()
    }

    private func isBound(_ slot: UIView, bindSeq: Int) -> Bool {
        self.slot === slot && self.bindSeq == bindSeq
    }

    private func unbindSlot() {
        guard let slot else { return }
        self.slot = nil
        bindSeq += 1
        sampledSize = nil
        sampledMarker = nil
        layout.slotSize = nil
        layout.slotRevision = nil
        layout.idealWidth = nil
        layout.invalidate(.unbind)
        telemetry("unbind", traceFields([:]))
        if container?.slot === slot { container?.slot = nil }
        if slot.superview === container { slot.removeFromSuperview() }
    }

    // MARK: Messages

    /// Main thread; `completion` runs exactly once. A send before the slot bind waits for it up to the timeout
    func sendMessage(attachSeq: Int, arguments: [String: any Sendable], completion: @escaping (Bool) -> Void) {
        guard attached, !host.isClosed, attachSeq == self.attachSeq, let context else {
            completion(false)
            return
        }
        if slot != nil, pendingSends.isEmpty, !draining {
            context.sendMessage(arguments)
            completion(true)
            return
        }
        // Overflow resolves alone and at once, also before the bind
        guard pendingSends.count < pendingSendLimit else {
            completion(false)
            return
        }
        pendingSendCounter += 1
        let id = pendingSendCounter
        let deadline = DispatchTime.now() + pendingSendTimeout
        pendingSends.append(
            PendingSend(id: id, arguments: arguments, attachSeq: attachSeq, completion: completion, deadline: deadline)
        )
        // Covers an attached instance whose slot is never bound
        DispatchQueue.main.asyncAfter(deadline: deadline) { [weak self] in
            MainActor.assumeIsolated { self?.expirePendingSend(id) }
        }
    }

    /// Timer of one entry; a no-op once the entry was removed
    private func expirePendingSend(_ id: Int) {
        guard let index = pendingSends.firstIndex(where: { $0.id == id }) else { return }
        let entry = pendingSends.remove(at: index)
        entry.completion(false)
    }

    /// Dispatches held sends in request order after a bind; each entry is re-checked right before dispatch
    private func flushPendingSends() {
        guard !draining, let boundSlot = slot else { return }
        let drainedAttachSeq = attachSeq
        draining = true
        // A completion that changes the attachment stops the drain; that transition settled the earlier sends
        while !pendingSends.isEmpty, attached, attachSeq == drainedAttachSeq {
            let entry = pendingSends.removeFirst()
            // An expired entry is never dispatched, even when its timer has not fired yet
            if DispatchTime.now() < entry.deadline, attached, !host.isClosed, entry.attachSeq == attachSeq,
               slot === boundSlot, let context {
                context.sendMessage(entry.arguments)
                entry.completion(true)
            } else {
                entry.completion(false)
            }
        }
        draining = false
        // Sends of a newer attach whose bind came during the drain
        if slot != nil, !pendingSends.isEmpty { flushPendingSends() }
    }

    /// Detach, a new attach, host close or disposal, after the transition: every held send resolves false
    func failPendingSends() {
        guard !pendingSends.isEmpty else { return }
        let entries = pendingSends
        pendingSends.removeAll()
        entries.forEach { $0.completion(false) }
    }

    // MARK: State

    /// The last published record
    func record() -> [String: Any] { publishedRecord }

    /// Publishes pending changes of an attached instance when they differ from the published record
    func flush(_ publication: Publication) {
        guard dirty, attached, hostPixels > 0 else { return }
        // The host became positive: the latest selection held for a fresh attach is applied once
        if let pending = pendingSelection {
            pendingSelection = nil
            _ = select(pending, source: nil)
        }
        dirty = false
        let readinessChanged = (offerState == .unknown) != (publishedState == .unknown)
        // Limits compare in physical pixels: both are rounded to the display scale
        guard contentDirty || readinessChanged || limit != publishedLimit else { return }
        emit(publication)
    }

    /// Detached instances keep changes locally; attach sends the full record
    private func scheduleEmit() {
        dirty = true
        guard attached, !emitScheduled else { return }
        emitScheduled = true
        // At most one deferred publication per display frame; the latest state wins
        AdaptyCustomElementFrameClock.shared.onNextFrame { [weak self] in
            guard let self else { return }
            self.emitScheduled = false
            self.flush(.deferred)
        }
    }

    /// Revision and record are built in one main-thread step
    private func emit(_ publication: Publication) {
        dirty = false
        guard !host.isClosed else { return }
        revision = AdaptyCustomElementSlots.nextRevision()
        publishedState = offerState
        publishedLimit = offerState == .unknown ? nil : limit
        publishedHeight = proposedHeight
        contentDirty = false
        if offerState != .unknown {
            offerHistory.append((revision, rawOffer, publishedLimit))
            if offerHistory.count > offerHistoryLimit { offerHistory.removeFirst() }
        }
        publishedRecord = buildRecord()
        publications[publication.rawValue, default: 0] += 1
        telemetry("publish", traceFields(["kind": publication.rawValue, "counters": publications]))
        RNAdaptyImpl.emitRawEvent(stateEvent, Self.json(publishedRecord))
    }

    private func buildRecord() -> [String: Any] {
        var record: [String: Any] = [
            "view_id": host.viewId,
            "instance_id": instanceId,
            "custom_id": customId,
            "custom_type": customType,
            "revision": revision,
            "attached": attached,
            "attach_seq": attachSeq,
            "direction": direction,
        ]
        if let snapshot { record["snapshot"] = snapshot }
        if publishedState != .unknown {
            record["constraints"] = [
                "max_width": publishedLimit.map { Double($0) as Any } ?? NSNull(),
                "proposed_height": publishedHeight.map { Double($0) as Any } ?? NSNull(),
            ]
        }
        return record
    }

    private func traceFields(_ fields: [String: Any]) -> [String: Any] {
        [
            "view_id": host.viewId, "custom_id": customId, "instance_id": instanceId,
            "attach_seq": attachSeq, "bind_seq": bindSeq, "revision": revision,
            "state": offerState.rawValue, "raw": rawOffer.map { $0 as Any } ?? NSNull(),
            "published_limit": publishedLimit.map { $0 as Any } ?? NSNull(), "host_width": host.width,
            "ideal": layout.idealWidth.map { $0 as Any } ?? NSNull(),
        ].merging(fields) { _, new in new }
    }

    private static func snapshot(_ context: AdaptyUICustomElementContext) -> [String: Any] {
        var strings: [String: Any] = [:]
        for key in context.stringKeys {
            strings[key] = context.attributedString(key).map { String($0.characters) } ?? NSNull()
        }
        var bindings: [String: Any] = [:]
        for key in context.bindingKeys {
            let value = context.variableJSONValue(byKey: key) ?? NSNull()
            bindings[key] = JSONSerialization.isValidJSONObject([value]) ? value : String(describing: value)
        }
        var assets: [String: Any] = [:]
        for key in context.assetKeys {
            assets[key] = describe(context.asset(key))
        }
        return [
            "payload": context.payloadJsonString ?? NSNull(),
            "strings": strings,
            "bindings": bindings,
            "assets": assets,
        ]
    }

    private static func describe(_ asset: AdaptyUIAsset?) -> Any {
        switch asset {
        case let .color(color):
            var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
            UIColor(color).getRed(&r, green: &g, blue: &b, alpha: &a)
            let hex = String(format: "#%02X%02X%02X%02X", Int(r * 255), Int(g * 255), Int(b * 255), Int(a * 255))
            return ["type": "color", "value": hex]
        case let .image(.remote(url, _)), let .image(.file(url)):
            return ["type": "image", "url": url.absoluteString]
        case .some:
            return ["type": "unsupported"]
        case .none:
            return NSNull()
        }
    }

    static func json(_ object: [String: Any]) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]),
              let string = String(data: data, encoding: .utf8) else { return "{}" }
        return string
    }
}

/// SwiftUI-observable sizing state of a container: frame `F` and ideal width `I` of the current binding
@MainActor
final class AdaptyCustomElementLayout: ObservableObject {
    enum InvalidationReason {
        case attach, unbind, hostWidth, slotFrame
    }

    enum SelectionSource: String {
        /// The pass was requested by the element's own frame change only
        case own = "self"
        case external, mixed
    }

    @Published private(set) var generation = 0
    weak var instance: AdaptyCustomElementInstance?
    /// Slot frame size sampled after a Fabric transaction
    var slotSize: CGSize?
    /// Marker read with `slotSize`; nil = unconfirmed. Not used for answers
    var slotRevision: Int?
    /// Last frame width confirmed by a marker that names an unbounded or bootstrap offer
    var idealWidth: CGFloat?
    private var pendingReasons: Set<InvalidationReason> = []
    private var invalidationQueued = false

    /// Bumps `generation` on the next main-queue turn
    func invalidate(_ reason: InvalidationReason) {
        pendingReasons.insert(reason)
        guard !invalidationQueued else { return }
        invalidationQueued = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.invalidationQueued = false
            self.generation += 1
        }
    }

    func consumeSelectionSource() -> SelectionSource {
        defer { pendingReasons.removeAll() }
        guard pendingReasons.contains(.slotFrame) else { return .external }
        return pendingReasons.count == 1 ? .own : .mixed
    }

    /// Rule 4: finite `p` → `min(F, p, host ceiling)`; nil or infinite → `I ?? F ?? 0`; height is the frame height
    @available(iOS 16.0, *)
    func answer(_ proposal: ProposedViewSize) -> CGSize {
        let frameWidth = slotSize?.width ?? 0
        let height = max(slotSize?.height ?? 0, 1)
        guard let width = proposal.width, width.isFinite else {
            return CGSize(width: idealWidth ?? frameWidth, height: height)
        }
        let ceiling = instance?.hostCeiling(forProposal: width) ?? width
        return CGSize(width: min(frameWidth, width, ceiling), height: height)
    }
}

final class AdaptyCustomElementContainerView: UIView {
    var instance: AdaptyCustomElementInstance?

    override func didMoveToWindow() {
        super.didMoveToWindow()
        updateCollapsed()
        instance?.windowChanged(hasWindow: window != nil)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        updateCollapsed()
    }

    /// The bound slot; the accessibility gate follows it across bind and unbind
    var slot: UIView? {
        didSet { updateSlotGate() }
    }
    private var collapsed = false
    /// Slot hidden by the gate and its own value, restored on expansion or unbind
    private weak var gatedSlot: UIView?
    private var gatedSlotPrior = false

    /// Zero-width remedy (§8.1): clipping does not stop accessibility activation, so a container narrower than
    /// one physical pixel hides its slot from accessibility and touch; restored on expansion
    private func updateCollapsed() {
        let scale = max(1, traitCollection.displayScale)
        let next = bounds.width * scale < 1 - 0.00001
        if collapsed != next {
            collapsed = next
            accessibilityElementsHidden = next
            isUserInteractionEnabled = !next
            updateSlotGate()
            if window != nil { UIAccessibility.post(notification: .layoutChanged, argument: nil) }
        } else {
            // Re-asserted on every layout in case RN props reset the slot's flag
            updateSlotGate()
        }
    }

    /// SwiftUI's platform-view host collects the slot's elements past the container flag, so the slot is gated too
    private func updateSlotGate() {
        let target = collapsed ? slot : nil
        if let gated = gatedSlot, gated !== target {
            gated.accessibilityElementsHidden = gatedSlotPrior
            gatedSlot = nil
        }
        guard let target else { return }
        if gatedSlot == nil {
            gatedSlotPrior = target.accessibilityElementsHidden
            gatedSlot = target
        }
        target.accessibilityElementsHidden = true
    }
}

/// Hosts by view id, and the entry points of Fabric and the module.
@objc(AdaptyCustomElementSlots)
@MainActor
public final class AdaptyCustomElementSlots: NSObject {
    private static var hosts: [String: AdaptyCustomElementHost] = [:]
    /// Process-global, so a host recreated under the same view id continues the revisions and never reuses
    /// an instance id; last revision handed out is the replay cursor
    private(set) static var cursor = 0
    private static var instanceCounter = 0

    static func nextRevision() -> Int {
        cursor += 1
        return cursor
    }

    static func makeInstanceId() -> String {
        instanceCounter += 1
        return String(instanceCounter)
    }

    static func emptySyncPayload() -> [String: Any] {
        ["records": [Any](), "cursor": cursor]
    }

    static func open(viewId: String, types: Set<String>) -> AdaptyCustomElementHost {
        hosts[viewId]?.close()
        let host = AdaptyCustomElementHost(viewId: viewId, types: types)
        hosts[viewId] = host
        return host
    }

    static func close(_ host: AdaptyCustomElementHost) {
        host.close()
        if hosts[host.viewId] === host { hosts[host.viewId] = nil }
    }

    @objc(didMountForViewId:)
    public static func didMount(viewId: String) {
        hosts[viewId]?.didMount()
    }

    @objc(bindSlot:viewId:instanceId:attachSeq:)
    public static func bind(slot: UIView, viewId: String, instanceId: String, attachSeq: Int) -> Bool {
        guard let instance = hosts[viewId]?.attachedInstance(instanceId) else { return false }
        return instance.bind(slot: slot, attachSeq: attachSeq)
    }

    @objc(unbindSlot:viewId:instanceId:)
    public static func unbind(slot: UIView, viewId: String, instanceId: String) {
        hosts[viewId]?.attachedInstance(instanceId)?.unbind(slot: slot)
    }

    /// Unknown or closed view ids give an empty replay at the current cursor
    static func sync(viewId: String) -> String {
        let payload = hosts[viewId]?.syncPayload() ?? emptySyncPayload()
        return AdaptyCustomElementInstance.json(payload)
    }

    static func sendMessage(
        viewId: String,
        instanceId: String,
        attachSeq: Int,
        arguments: [String: any Sendable],
        completion: @escaping (Bool) -> Void
    ) {
        guard let instance = hosts[viewId]?.attachedInstance(instanceId) else {
            completion(false)
            return
        }
        instance.sendMessage(attachSeq: attachSeq, arguments: arguments, completion: completion)
    }
}

/// Per-view resolver: hands the element to React Native when JS mapped its type (iOS 16+ only).
@MainActor
struct AdaptyRNCustomElementsResolver: AdaptyUICustomElementsResolver {
    let host: AdaptyCustomElementHost

    func view(forType type: String, id: String, context: AdaptyUICustomElementContext) -> AnyView? {
        guard #available(iOS 16.0, *), host.types.contains(type) else { return nil }
        return AnyView(
            AdaptyCustomElementHostView(host: host, customId: id, customType: type, elementContext: context)
        )
    }
}

@available(iOS 16.0, *)
private struct AdaptyCustomElementHostView: View {
    let host: AdaptyCustomElementHost
    let customId: String
    let customType: String
    let elementContext: AdaptyUICustomElementContext

    @StateObject private var layout = AdaptyCustomElementLayout()

    var body: some View {
        AdaptyCustomElementSizingLayout(sizing: layout, generation: layout.generation) {
            AdaptyCustomElementRepresentable(
                host: host,
                customId: customId,
                customType: customType,
                elementContext: elementContext,
                layout: layout
            )
        }
    }
}

/// Answers sizing queries from the model and selects the offer in placement only.
/// SwiftUI runs layout on the main thread.
@available(iOS 16.0, *)
private struct AdaptyCustomElementSizingLayout: Layout {
    let sizing: AdaptyCustomElementLayout
    /// Re-runs the layout when the sizing state changes
    let generation: Int

    func sizeThatFits(proposal: ProposedViewSize, subviews _: Subviews, cache _: inout ()) -> CGSize {
        MainActor.assumeIsolated { sizing.answer(proposal) }
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache _: inout ()) {
        MainActor.assumeIsolated { sizing.instance?.place(proposal) }
        subviews.first?.place(
            at: bounds.origin, anchor: .topLeading,
            proposal: ProposedViewSize(width: bounds.width, height: bounds.height)
        )
    }
}

private struct AdaptyCustomElementRepresentable: UIViewRepresentable {
    let host: AdaptyCustomElementHost
    let customId: String
    let customType: String
    let elementContext: AdaptyUICustomElementContext
    let layout: AdaptyCustomElementLayout

    func makeUIView(context: Context) -> AdaptyCustomElementContainerView {
        let container = AdaptyCustomElementContainerView()
        container.clipsToBounds = true
        let instance = AdaptyCustomElementInstance(
            host: host,
            customId: customId,
            customType: customType,
            container: container,
            layout: layout
        )
        instance.update(context: elementContext)
        instance.updateDirection(context.environment.layoutDirection)
        container.instance = instance
        return container
    }

    func updateUIView(_ container: AdaptyCustomElementContainerView, context: Context) {
        container.instance?.updateDirection(context.environment.layoutDirection)
        container.instance?.update(context: elementContext)
    }

    /// The container adopts the allocation of the sizing layout
    @available(iOS 16.0, *)
    func sizeThatFits(
        _ proposal: ProposedViewSize, uiView _: AdaptyCustomElementContainerView, context _: Context
    ) -> CGSize? {
        proposal.replacingUnspecifiedDimensions(by: .zero)
    }

    static func dismantleUIView(_ container: AdaptyCustomElementContainerView, coordinator _: ()) {
        container.instance?.end()
        container.instance = nil
    }
}

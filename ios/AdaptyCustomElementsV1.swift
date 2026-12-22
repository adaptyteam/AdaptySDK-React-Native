import UIKit
@_spi(AdaptyCustomElementsHosting) import AdaptyPlugin

// Custom elements wire v1 (experimental), Fabric only: the native SDK owns the slots, their
// sizing and lifetime. RN renders one <View nativeID="<handle>:<token>"> per slot of the
// snapshot as a child of AdaptyFlowView; this adapter binds it to its native slot and
// reports its committed size with the offer token it was laid out for.

/// Debug-level telemetry; the message is built only when the level is enabled
@MainActor
private func telemetry(_ event: String, _ fields: @autoclosure () -> [String: Any]) {
    #if DEBUG
    AdaptyCustomElementsV1Debug.forward(event, fields)
    #endif
    Log.customElements.debug("\(event) \(telemetryJSON(fields()))")
}

private func telemetryJSON(_ object: [String: Any]) -> String {
    guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else { return "{}" }
    return String(decoding: data, as: UTF8.self)
}

@MainActor
enum AdaptyCustomElementsV1 {
    /// Exported as the `customElementsProtocol` constant; `nil` is an ordinary flow (no custom elements)
    #if RCT_NEW_ARCH_ENABLED
    nonisolated static let protocolVersion: Int? = 1
    #else
    nonisolated static let protocolVersion: Int? = nil
    #endif

    /// Methods that enter through `AdaptyPlugin.executeCustomElementRequest` (ordered, synchronous on main)
    nonisolated static let orderedMethods: Set<String> = [
        "adapty_ui_get_custom_elements",
        "adapty_ui_send_custom_element_message",
        "adapty_ui_surrender_custom_element",
    ]

    /// The JS runtime is gone: its sessions end, live occurrences fall back
    static func closeRuntime() {
        #if DEBUG
        AdaptyCustomElementsV1Debug.runtimeClosed()
        #endif
        AdaptyPlugin.customElementSessions.closeRuntime()
    }

    /// `^[A-Za-z0-9_-]{1,64}$`
    private static func isHandle(_ value: Substring) -> Bool {
        (1 ... 64).contains(value.utf8.count) && value.utf8.allSatisfy { byte in
            switch byte {
            case UInt8(ascii: "A") ... UInt8(ascii: "Z"), UInt8(ascii: "a") ... UInt8(ascii: "z"),
                 UInt8(ascii: "0") ... UInt8(ascii: "9"), UInt8(ascii: "_"), UInt8(ascii: "-"):
                true
            default:
                false
            }
        }
    }

    /// nativeID "<handle>:<token>"; nil for any other child
    static func slotMarker(of view: UIView) -> SlotMarker? {
        guard view.responds(to: NSSelectorFromString("nativeId")),
              let nativeId = view.value(forKey: "nativeId") as? String
        else { return nil }
        let parts = nativeId.split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count == 2,
              isHandle(parts[0]),
              let token = Int64(parts[1]), token >= 0
        else { return nil }
        return SlotMarker(handle: String(parts[0]), token: token)
    }

    /// A v1 slot marker: the slot's handle and the offer token its frame was laid out for
    struct SlotMarker {
        let handle: String
        let token: Int64
    }
}

/// Fabric children of one host incarnation bound to their native slots. Main thread only.
///
/// A child is bound into its slot on insertion and unbound on its exact removal.
/// Its committed size and applied token are sampled after every Fabric mounting transaction.
@MainActor
final class AdaptyCustomElementsV1Host {
    private struct Sample: Equatable {
        let size: CGSize
        let token: Int64
    }

    private final class Bound {
        let child: UIView
        let handle: String
        let binding: any PluginElementBinding
        var last: Sample?

        init(child: UIView, handle: String, binding: any PluginElementBinding) {
            self.child = child
            self.handle = handle
            self.binding = binding
        }
    }

    private static var lastHostId = 0

    /// Number of this host object, from 1; a trace field only, the SDK never sees it
    let hostId: Int
    let viewId: String
    let session: any PluginElementSession
    // By child identity, in bind order
    private var bound: [Bound] = []
    /// Order of the samples submitted by this host
    private var sampleSerial = 0
    private(set) var isClosed = false

    init(viewId: String, session: any PluginElementSession) {
        Self.lastHostId += 1
        hostId = Self.lastHostId
        self.viewId = viewId
        self.session = session
    }

    /// Children bound right now; native may have revoked a record's binding already
    var boundCount: Int { bound.filter { $0.binding.isBound }.count }

    #if DEBUG
    /// Every handle this host has bound or held so far, in that order
    private(set) var debugHandles: [String] = []

    func debugRecordHandle(_ handle: String) {
        if !debugHandles.contains(handle) { debugHandles.append(handle) }
    }
    #endif

    /// Binds a slot child; a stale handle or a failed insertion leaves it unbound (never mounted elsewhere)
    func mount(_ child: UIView, marker: AdaptyCustomElementsV1.SlotMarker) {
        guard !isClosed, find(child) == nil else { return }
        #if DEBUG
        if AdaptyCustomElementsV1Debug.holdsBind(self, child: child, marker: marker) { return }
        #endif
        bind(child, marker: marker)
    }

    /// `true` once bound
    @discardableResult
    private func bind(_ child: UIView, marker: AdaptyCustomElementsV1.SlotMarker) -> Bool {
        guard let binding = session.bind(marker.handle, child: child) else {
            telemetry("v1_bind_rejected", fields(marker.handle, ["token": marker.token, "child": child.tag]))
            return false
        }
        bound.append(Bound(child: child, handle: marker.handle, binding: binding))
        #if DEBUG
        debugRecordHandle(marker.handle)
        #endif
        telemetry("v1_bind", fields(marker.handle, ["token": marker.token, "child": child.tag]))
        return true
    }

    #if DEBUG
    /// A bind held by the trace latch, replayed late: the outcome native gave it
    func bindReleased(_ child: UIView, marker: AdaptyCustomElementsV1.SlotMarker) -> String {
        if isClosed { return "host_closed" }
        if find(child) != nil { return "already_bound" }
        guard bind(child, marker: marker), let entry = find(child) else { return "rejected" }
        // No further Fabric transaction may come
        sample(entry)
        return "bound"
    }
    #endif

    /// Exact-child removal; `false` when the child is not bound here
    @discardableResult
    func unmount(_ child: UIView) -> Bool {
        guard let index = bound.firstIndex(where: { $0.child === child }) else { return false }
        release(bound.remove(at: index))
        return true
    }

    /// A Fabric mounting transaction has been applied: frames and markers are committed
    func didMountTransaction() {
        bound.forEach(sample)
    }

    /// Unbinds every child; later mounts bind nothing. The wrapper closes the session.
    func close() {
        guard !isClosed else { return }
        isClosed = true
        let entries = bound
        bound.removeAll()
        entries.forEach(release)
    }

    private func release(_ entry: Bound) {
        entry.binding.unbind()
        telemetry("v1_unbind", fields(entry.handle))
    }

    // The committed size and the token it was laid out for (Fabric applies props before layout in
    // one transaction). Native ignores a stale binding, so this only skips unchanged samples.
    private func sample(_ entry: Bound) {
        let child = entry.child
        // Revoked by native (slot ended or rebound): nothing to report
        guard entry.binding.isBound else { return }
        // The child already names another slot: it is not this record's to touch
        guard let marker = AdaptyCustomElementsV1.slotMarker(of: child), marker.handle == entry.handle else { return }
        let size = child.bounds.size
        // The slot places the child: Fabric's origin (e.g. `start: 0` under RTL) is reset
        let center = CGPoint(x: size.width / 2, y: size.height / 2)
        if child.center != center {
            telemetry("v1_slot_origin", fields(entry.handle, [
                "x": child.frame.minX, "y": child.frame.minY,
            ]))
            child.center = center
        }
        let sample = Sample(size: size, token: marker.token)
        guard sample != entry.last else { return }
        entry.last = sample
        sampleSerial += 1
        // `lw`/`lh`: logical size (points), as on Android
        telemetry("v1_slot_frame", fields(entry.handle, [
            "serial": sampleSerial, "token": marker.token, "w": size.width, "h": size.height,
            "lw": size.width, "lh": size.height,
        ]))
        #if DEBUG
        let binding = entry.binding
        let token = marker.token
        if AdaptyCustomElementsV1Debug.holdsSample(
            self,
            handle: entry.handle,
            token: token,
            size: size,
            submit: { binding.submitMeasuredSize(size, forOffer: token) }
        ) { return }
        #endif
        entry.binding.submitMeasuredSize(size, forOffer: marker.token)
    }

    private func find(_ child: UIView) -> Bound? {
        bound.first { $0.child === child }
    }

    private func fields(_ handle: String, _ extra: [String: Any] = [:]) -> [String: Any] {
        var result: [String: Any] = ["view_id": viewId, "host": hostId, "handle": handle]
        extra.forEach { result[$0] = $1 }
        return result
    }
}

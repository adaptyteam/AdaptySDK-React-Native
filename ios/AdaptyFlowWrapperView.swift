import UIKit
import Adapty
import AdaptyUI
@_spi(AdaptyCustomElementsHosting) import AdaptyPlugin

@objc(AdaptyFlowWrapperView)
public final class AdaptyFlowWrapperView: UIView {
    private var child: UIView?

    // Invalidate in-flight loads at once: the setup itself is deferred
    @objc(viewId) public var viewId: NSString = "NO_ID" as NSString {
        didSet {
            guard viewId != oldValue else { return }
            setupGeneration += 1
            // A new id is a new configuration: release everything of the old one
            teardown()
            #if DEBUG
            debugCloseRetired()
            #endif
            scheduleSetup()
        }
    }

    @objc(flowJson) public var flowJson: NSString = "{}" {
        didSet {
            setupGeneration += 1
            scheduleSetup()
        }
    }

    /// `custom_type`s JS renders; empty means no per-view resolver
    @objc(customElementTypes) public var customElementTypes: [String] = [] {
        didSet {
            setupGeneration += 1
            scheduleSetup()
        }
    }

    private var setupScheduled = false
    private var setupTask: Task<Void, Never>?
    private var customElementHost: AdaptyCustomElementHost?
    // Custom elements v1: the setup owner of this host (one per native view) and the leases of its session
    private var flowSetup: AdaptyPluginFlowSetup?
    private var v1Host: AdaptyCustomElementsV1Host?
    private var isDisposed = false

    private func scheduleSetup() {
        guard !setupScheduled, !isDisposed else { return }
        setupScheduled = true
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.setupScheduled = false
            guard !self.isDisposed else { return }
            self.setupView()
        }
    }

    private func cleanupChild() {
        guard let child = child else { return }
        child.removeFromSuperview()
        self.child = nil
    }

    // Bumped on every setup and prop change; a stale load is dropped
    private var setupGeneration = 0
    // Below iOS 16 the error is reported once per view id
    private var reportedUnsupportedViewId: String?

    /// Cancels setup and closes the custom element host of the current configuration
    private func teardown() {
        setupTask?.cancel()
        setupTask = nil
        // v1: leases first, then the session and the hosted elements of its configuration
        v1Host?.close()
        v1Host = nil
        flowSetup?.end()
        if let host = customElementHost {
            AdaptyCustomElementSlots.close(host)
            customElementHost = nil
        }
        cleanupChild()
    }

    // MARK: - Custom elements v1 (Fabric children of AdaptyFlowComponentView)

    /// `false` for a child that is not a v1 slot. A v1 slot is never mounted as a plain subview:
    /// it is adopted by its lease, or left unbound (stale key, no session)
    @objc(mountCustomElementChild:)
    public func mountCustomElementChild(_ child: UIView) -> Bool {
        guard let marker = AdaptyCustomElementsV1.slotMarker(of: child) else { return false }
        v1Host?.mount(child, marker: marker)
        return true
    }

    /// Exact-child release; `false` for a child that is neither bound nor a v1 slot
    @objc(unmountCustomElementChild:)
    public func unmountCustomElementChild(_ child: UIView) -> Bool {
        if v1Host?.unmount(child) == true { return true }
        #if DEBUG
        AdaptyCustomElementsV1Debug.heldBindRemoved(child)
        if debugRetired.contains(where: { $0.host.unmount(child) }) { return true }
        #endif
        return AdaptyCustomElementsV1.slotMarker(of: child) != nil
    }

    /// After every mounting transaction: committed slot frames and markers
    @objc(customElementsDidMount)
    public func customElementsDidMount() {
        v1Host?.didMountTransaction()
    }

    /// Host drop (Fabric `invalidate`): nothing of this view may register afterwards
    @objc(dispose)
    public func dispose() {
        isDisposed = true
        teardown()
        #if DEBUG
        debugCloseRetired()
        #endif
    }

    #if DEBUG
    // MARK: - Slot conformance trace (debug builds only)

    /// Earlier incarnations kept open by `debugReplaceHost()` until `debugCloseRetired()`
    private var debugRetired: [(host: AdaptyCustomElementsV1Host, setup: AdaptyPluginFlowSetup)] = []

    var debugHasHost: Bool { v1Host != nil && !isDisposed }

    /// A new incarnation of this host under the same view id: its session fences the current one,
    /// whose leases and setup end only on `debugCloseRetired()` (a late close)
    func debugReplaceHost() -> [String: Any]? {
        guard let host = v1Host, let setup = flowSetup, !isDisposed else { return nil }
        debugRetired.append((host, setup))
        v1Host = nil
        flowSetup = nil
        setupView()
        return [
            "view_id": viewId as String,
            "retired_epoch": host.session.epoch,
            "epoch": v1Host.map { $0.session.epoch as Any } ?? NSNull(),
        ]
    }

    /// Closes the replaced incarnations; their epochs
    @discardableResult
    func debugCloseRetired() -> [Int64] {
        let retired = debugRetired
        debugRetired.removeAll()
        retired.forEach { entry in
            entry.host.close()
            entry.setup.end()
        }
        return retired.map { $0.host.session.epoch }
    }

    func debugState() -> [String: Any]? {
        guard v1Host != nil || !debugRetired.isEmpty else { return nil }
        return [
            "view_id": viewId as String,
            "epoch": v1Host.map { $0.session.epoch as Any } ?? NSNull(),
            "bound": v1Host?.boundCount ?? 0,
            "retired": debugRetired.map { entry -> [String: Any] in
                ["epoch": entry.host.session.epoch, "bound": entry.host.boundCount]
            },
        ]
    }
    #endif

    public override func layoutSubviews() {
        super.layoutSubviews()
        customElementHost?.updateWidth(bounds.width)
    }

    private func setupView() {
        setupGeneration += 1
        let generation = setupGeneration

        // Every setup starts a new configuration
        teardown()

        let json = flowJson as String
        let id = viewId as String
        guard id != "NO_ID" else { return }

        Log.wrapper.verbose("[AdaptyFlowWrapperView] setupView: \(id)")

        // Native flow rendering requires iOS 16
        guard #available(iOS 16.0, *) else {
            guard reportedUnsupportedViewId != id else { return }
            reportedUnsupportedViewId = id
            RNAdaptyImpl.emitPluginEvent(FlowViewErrorEvent(
                view: FlowViewIdentity(viewId: id, flowJson: json),
                error: .ui(.platformNotSupported)
            ))
            Log.wrapper.error("Adapty flows require iOS 16.0 or newer")
            return
        }

        let types = Set(customElementTypes)
        if !types.isEmpty, AdaptyCustomElementsV1.protocolVersion != nil {
            setupV1(id: id, json: json, types: types, generation: generation)
            return
        }

        var resolver: AdaptyRNCustomElementsResolver?
        if !types.isEmpty {
            let host = AdaptyCustomElementSlots.open(viewId: id, types: types)
            customElementHost = host
            host.updateWidth(bounds.width)
            resolver = AdaptyRNCustomElementsResolver(host: host)
        }

        setupTask = Task { @MainActor [weak self] in
            do {
                let config = try await AdaptyPlugin.getFlowViewConfiguration(
                    withJson: json,
                    customElementsResolver: resolver
                )

                // The host may be dropped or reconfigured while awaiting
                guard let self, self.isCurrentSetup(generation, id) else { return }
                self.present(config, id: id)
            } catch {
                guard let self, self.isCurrentSetup(generation, id) else { return }
                self.reportSetupError(error, id: id, json: json)
            }
        }
    }

    /// v1 setup: the session opens synchronously (its epoch fences the previous host of the view id);
    /// a `nil` session is the ordinary flow
    @available(iOS 16.0, *)
    private func setupV1(id: String, json: String, types: Set<String>, generation: Int) {
        let setup = flowSetup ?? AdaptyPluginFlowSetup()
        flowSetup = setup
        let ticket = setup.begin(viewId: id, types: types, protocol: AdaptyCustomElementsV1.protocolVersion)
        if let session = setup.session {
            v1Host = AdaptyCustomElementsV1Host(session: session)
            #if DEBUG
            AdaptyCustomElementsV1Debug.register(self)
            #endif
        }

        setupTask = Task { @MainActor [weak self] in
            do {
                // nil: the setup or this host is no longer current, nothing is registered
                guard let config = try await setup.loadConfiguration(
                    withJson: json,
                    for: ticket,
                    isHostCurrent: { [weak self] in self?.isCurrentSetup(generation, id) ?? false }
                ) else { return }
                guard let self, self.isCurrentSetup(generation, id) else { return }
                self.present(config, id: id)
            } catch {
                guard let self, self.isCurrentSetup(generation, id), setup.isCurrent(ticket) else { return }
                self.reportSetupError(error, id: id, json: json)
            }
        }
    }

    @available(iOS 16.0, *)
    private func present(_ config: AdaptyUI.FlowConfiguration, id: String) {
        let handler = SwiftAdaptyPluginEventHandler { event in
            RNAdaptyImpl.emitPluginEvent(event)
        }

        guard let parentViewController = findViewController() else { return }

        let uiView = AdaptyFlowPlatformViewWrapper(
            viewId: id,
            eventHandler: handler,
            configuration: config,
            parentVC: parentViewController
        )

        addSubview(uiView)
        uiView.translatesAutoresizingMaskIntoConstraints = false

        NSLayoutConstraint.activate([
            uiView.leadingAnchor.constraint(equalTo: leadingAnchor),
            uiView.trailingAnchor.constraint(equalTo: trailingAnchor),
            uiView.topAnchor.constraint(equalTo: topAnchor),
            uiView.bottomAnchor.constraint(equalTo: bottomAnchor),
        ])

        child = uiView
    }

    /// The view stays empty: report the error createFlowView would fail with
    private func reportSetupError(_ error: Error, id: String, json: String) {
        Log.wrapper.error("[AdaptyFlowWrapperView] \(id): \(error.localizedDescription)")
        RNAdaptyImpl.emitPluginEvent(FlowViewErrorEvent(
            view: FlowViewIdentity(viewId: id, flowJson: json),
            error: FlowViewError(error)
        ))
    }

    private func isCurrentSetup(_ generation: Int, _ id: String) -> Bool {
        !Task.isCancelled && !isDisposed && setupGeneration == generation && (viewId as String) == id
    }

    deinit {
        setupTask?.cancel()
        // Paper has no invalidate; Fabric already closed it in dispose(). The setup owner has no
        // deinit of its own: ending it here releases a session that dispose() did not reach
        let (host, v1Host, flowSetup) = (customElementHost, self.v1Host, self.flowSetup)
        if host != nil || v1Host != nil || flowSetup != nil {
            Task { @MainActor in
                if let host { AdaptyCustomElementSlots.close(host) }
                v1Host?.close()
                flowSetup?.end()
            }
        }
        #if DEBUG
        let retired = debugRetired
        if !retired.isEmpty {
            Task { @MainActor in
                retired.forEach { entry in
                    entry.host.close()
                    entry.setup.end()
                }
            }
        }
        #endif
        cleanupChild()
    }

    private func findViewController() -> UIViewController? {
        var responder: UIResponder? = self
        while let nextResponder = responder?.next {
            if let viewController = nextResponder as? UIViewController {
                return viewController
            }
            responder = nextResponder
        }
        return nil
    }
}

/// `flow_view_did_receive_error` of an embedded flow view that never showed its flow:
/// below iOS 16, or when the flow fails to load.
private struct FlowViewErrorEvent: AdaptyPluginEvent {
    let id = "flow_view_did_receive_error"
    let view: FlowViewIdentity
    let error: FlowViewError

    enum CodingKeys: String, CodingKey {
        case id
        case view
        case error
    }
}

/// Error of an embedded flow view, encoded like the bridge's own errors
/// (`adapty_code`, `message`, `detail`) with the code createFlowView fails with.
private enum FlowViewError: Encodable {
    case adapty(AdaptyError)
    case ui(AdaptyUIError)
    case plugin(AdaptyPluginError)
    case other(code: Int, message: String, detail: String)

    init(_ error: Error) {
        switch error {
        case let error as AdaptyError:
            self = .adapty(error)
        case let error as AdaptyUIError:
            self = .ui(error)
        case let error as AdaptyPluginError:
            self = .plugin(error)
        case let error as DecodingError:
            // As the bridge fails a create flow view request with undecodable params
            let message = "Request params of method:adapty_ui_create_flow_view is invalid"
            self = .other(
                code: AdaptyError.ErrorCode.decodingFailed.rawValue,
                message: "\(message): \(error.localizedDescription)",
                detail: "AdaptyPluginError.decodingFailed: \(message) \(String(describing: error))"
            )
        default:
            // As the bridge fails a request with an unknown error
            self = .other(
                code: AdaptyError.ErrorCode.unknown.rawValue,
                message: "Unknown: \(error.localizedDescription)",
                detail: "AdaptyPluginError.unknown: \(String(describing: error))"
            )
        }
    }

    private enum CodingKeys: String, CodingKey {
        case code = "adapty_code"
        case message
        case detail
    }

    func encode(to encoder: Encoder) throws {
        switch self {
        case let .adapty(error):
            try error.encode(to: encoder)
        case let .ui(error):
            try error.encode(to: encoder)
        case let .plugin(error):
            try error.encode(to: encoder)
        case let .other(code, message, detail):
            var container = encoder.container(keyedBy: CodingKeys.self)
            try container.encode(code, forKey: .code)
            try container.encode(message, forKey: .message)
            try container.encode(detail, forKey: .detail)
        }
    }
}

/// `AdaptyUI.FlowView` of an embedded view that was never built: the view id and
/// the placement and variation of the flow from `flowJson`.
private struct FlowViewIdentity: Encodable {
    let id: String
    let placementId: String
    let variationId: String

    enum CodingKeys: String, CodingKey {
        case id
        case placementId = "placement_id"
        case variationId = "variation_id"
    }

    init(viewId: String, flowJson: String) {
        let params = flowJson.data(using: .utf8)
            .flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        let flow = params?["flow"] as? [String: Any]
        let placement = flow?["placement"] as? [String: Any]

        id = viewId
        placementId = placement?["developer_id"] as? String ?? ""
        variationId = flow?["variation_id"] as? String ?? ""
    }
}

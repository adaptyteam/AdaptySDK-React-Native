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
    // Custom elements v1: the session of the current configuration and the children bound to its slots
    private var session: (any PluginElementSession)?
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

    /// Cancels setup and closes the custom element session of the current configuration
    private func teardown() {
        setupTask?.cancel()
        setupTask = nil
        // v1: bindings first, then the session and its slots
        v1Host?.close()
        v1Host = nil
        session?.close()
        session = nil
        cleanupChild()
    }

    // MARK: - Custom elements v1 (Fabric children of AdaptyFlowComponentView)

    // Children this wrapper swallowed as v1 slots; unmount answers for exactly these
    private let swallowedSlots = NSHashTable<UIView>.weakObjects()

    /// A custom element host: it declares types on a protocol-capable build, session or not
    private var isCustomElementHost: Bool {
        !customElementTypes.isEmpty && AdaptyCustomElementsV1.protocolVersion != nil
    }

    /// `false` for a child that is not a v1 slot of this host: an ordinary flow keeps a child whose
    /// `nativeID` merely looks like a marker. A v1 slot is never mounted as a plain subview:
    /// it is bound to its slot, or left unbound (stale key, no session)
    @objc(mountCustomElementChild:)
    public func mountCustomElementChild(_ child: UIView) -> Bool {
        guard isCustomElementHost, let marker = AdaptyCustomElementsV1.slotMarker(of: child) else { return false }
        swallowedSlots.add(child)
        v1Host?.mount(child, marker: marker)
        return true
    }

    /// Exact-child release; `false` for a child that is neither bound nor a v1 slot
    @objc(unmountCustomElementChild:)
    public func unmountCustomElementChild(_ child: UIView) -> Bool {
        let swallowed = swallowedSlots.contains(child)
        swallowedSlots.remove(child)
        if v1Host?.unmount(child) == true { return true }
        #if DEBUG
        AdaptyCustomElementsV1Debug.heldBindRemoved(child)
        if debugRetired.contains(where: { $0.unmount(child) }) { return true }
        #endif
        return swallowed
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

    /// Host objects replaced by `debugReplaceHost()` (their sessions have ended), until `debugCloseRetired()`
    private var debugRetired: [AdaptyCustomElementsV1Host] = []

    var debugHasHost: Bool { v1Host != nil && !isDisposed }

    /// A new incarnation of this host under the same view id: its session ends the current one at
    /// once; the old host objects are kept for the late close of `debugCloseRetired()`
    func debugReplaceHost() -> [String: Any]? {
        guard let host = v1Host, !isDisposed else { return nil }
        debugRetired.append(host)
        v1Host = nil
        session = nil
        setupView()
        return [
            "view_id": viewId as String,
            "retired_epoch": host.session.epoch,
            "epoch": session.map { $0.epoch as Any } ?? NSNull(),
        ]
    }

    /// Closes the replaced incarnations; their epochs
    @discardableResult
    func debugCloseRetired() -> [Int64] {
        let retired = debugRetired
        debugRetired.removeAll()
        retired.forEach { host in
            host.close()
            host.session.close()
        }
        return retired.map(\.session.epoch)
    }

    /// The runtime is gone: forget the replaced incarnations without replaying their close
    func debugDropRetired() {
        debugRetired.removeAll()
    }

    func debugState() -> [String: Any]? {
        guard v1Host != nil || !debugRetired.isEmpty else { return nil }
        return [
            "view_id": viewId as String,
            "epoch": session.map { $0.epoch as Any } ?? NSNull(),
            "session_open": session?.isOpen ?? false,
            "bound": v1Host?.boundCount ?? 0,
            "retired": debugRetired.map { host -> [String: Any] in
                ["epoch": host.session.epoch, "session_open": host.session.isOpen, "bound": host.boundCount]
            },
        ]
    }
    #endif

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

        // v1: the session opens synchronously; a `nil` session (no types, no protocol) is the ordinary flow
        let types = Set(customElementTypes)
        let session = AdaptyCustomElementsV1.protocolVersion != nil
            ? AdaptyPlugin.customElementSessions.open(viewId: id, types: types)
            : nil
        if let session {
            self.session = session
            v1Host = AdaptyCustomElementsV1Host(viewId: id, session: session)
            #if DEBUG
            AdaptyCustomElementsV1Debug.register(self)
            #endif
        }

        setupTask = Task { @MainActor [weak self] in
            do {
                let config: AdaptyUI.FlowConfiguration
                if let session {
                    config = try await AdaptyPlugin.getFlowViewConfiguration(
                        withJson: json,
                        customElementsResolver: session.resolver
                    )
                } else {
                    config = try await AdaptyPlugin.getFlowViewConfiguration(withJson: json)
                }

                // The host may be dropped or reconfigured, the session ended while awaiting
                guard let self, self.isCurrentSetup(generation, id), session?.isOpen != false else { return }
                self.present(config, id: id)
            } catch {
                guard let self, self.isCurrentSetup(generation, id), session?.isOpen != false else { return }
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
        // Paper has no invalidate; Fabric already closed both in dispose()
        let (v1Host, session) = (self.v1Host, self.session)
        if v1Host != nil || session != nil {
            Task { @MainActor in
                v1Host?.close()
                session?.close()
            }
        }
        #if DEBUG
        let retired = debugRetired
        if !retired.isEmpty {
            Task { @MainActor in
                retired.forEach { host in
                    host.close()
                    host.session.close()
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

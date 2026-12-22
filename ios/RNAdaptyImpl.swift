import Foundation
import Adapty
import AdaptyUI
@_spi(AdaptyCustomElementsHosting) import AdaptyPlugin

enum Log {
    typealias Category = AdaptyPlugin.LogCategory

    static let wrapper = Category(subsystem: "io.adapty.react", name: "wrapper")
    static let customElements = Category(subsystem: "io.adapty.react", name: "custom_elements")
}

// Swift side of the RNAdapty module; RNAdapty.mm declares this interface by hand,
// so every member keeps an explicit ObjC name. Must stay `public` to export the class symbol.
@objc(RNAdaptyImpl)
public final class RNAdaptyImpl: NSObject {
    // Weak reference to forward events from native views
    private static weak var shared: RNAdaptyImpl?

    private let sendEvent: (String, String) -> Void

    @objc(initWithSendEvent:)
    public init(sendEvent: @escaping (String, String) -> Void) {
        self.sendEvent = sendEvent
        super.init()
        RNAdaptyImpl.pendingLock.lock()
        RNAdaptyImpl.shared = self
        RNAdaptyImpl.instanceCount += 1
        // The first instance keeps events emitted before the module was created;
        // after a dev reload they belong to views of the previous runtime
        if RNAdaptyImpl.instanceCount > 1 {
            RNAdaptyImpl.pendingEvents.removeAll()
        }
        RNAdaptyImpl.pendingLock.unlock()

        // The queue of the ordered requests: registered before the first of them, and an
        // older module cannot register after a newer one
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                let assetResolver: (String) -> URL? = { @MainActor assetId in
                    return Bundle.main.url(forResource: assetId, withExtension: nil)
                }
                if #available(iOS 15.0, *) {
                    AdaptyPlugin.register(createPaywallView: assetResolver)
                }
                AdaptyPlugin.register(setFallbackRequests: assetResolver)

                AdaptyPlugin.register(eventHandler: SwiftAdaptyPluginEventHandler { [weak self] event in
                    self?.handlePluginEvent(event)
                })
            }
        }
    }

    // A list of emittable events to JavaScript
    @objc(supportedEvents)
    public static var supportedEvents: [String] {
        var events = [
            "did_load_latest_profile",
            "did_receive_promoted_purchase",
            "flow_view_did_perform_action",
            "flow_view_did_select_product",
            "flow_view_did_start_purchase",
            "flow_view_did_finish_purchase",
            "flow_view_did_fail_purchase",
            "flow_view_did_start_restore",
            "flow_view_did_finish_restore",
            "flow_view_did_fail_restore",
            "flow_view_did_receive_error",
            "flow_view_did_fail_loading_products",
            "flow_view_did_finish_web_payment_navigation",
            "flow_view_did_appear",
            "flow_view_did_disappear",
            "flow_view_did_ask_permission",
            "flow_view_did_ask_localization",
            "flow_view_did_request_app_review",
            "flow_view_observer_did_initiate_purchase",
            "flow_view_observer_did_initiate_restore",
            "flow_view_did_receive_analytic_event",
            "onboarding_did_fail_with_error",
            "onboarding_on_analytics_action",
            "onboarding_did_finish_loading",
            "onboarding_on_close_action",
            "onboarding_on_custom_action",
            "onboarding_on_paywall_action",
            "onboarding_on_state_updated_action",
            "on_installation_details_success",
            "on_installation_details_fail",
            // Custom elements v1: emitted through AdaptyPlugin.sharedEventHandler, never queued
            "flow_view_custom_elements_changed",
        ]
        #if DEBUG
        events.append(AdaptyCustomElementsV1Debug.traceEvent)
        #endif
        return events
    }

    /// `customElementsProtocol` module constant: 1 on Fabric, nil (JS null) otherwise
    @objc(customElementsProtocol)
    public static var customElementsProtocol: NSNumber? {
        AdaptyCustomElementsV1.protocolVersion.map { NSNumber(value: $0) }
    }

    /// Module invalidation (reload, teardown): this JS runtime's custom element sessions end
    @objc(invalidate)
    public func invalidate() {
        if Thread.isMainThread {
            MainActor.assumeIsolated { AdaptyCustomElementsV1.closeRuntime() }
        } else {
            DispatchQueue.main.async { AdaptyCustomElementsV1.closeRuntime() }
        }
    }

    // RN doesn't like when events fire
    // while nobody is listening
    // Omit warnings with this
    // Set from start/stopObserving on the module method queue (not main)
    @objc(hasListeners)
    public var hasListeners: Bool {
        get {
            RNAdaptyImpl.pendingLock.lock()
            defer { RNAdaptyImpl.pendingLock.unlock() }
            return listening
        }
        set {
            RNAdaptyImpl.pendingLock.lock()
            defer { RNAdaptyImpl.pendingLock.unlock() }
            listening = newValue
            guard newValue, !RNAdaptyImpl.pendingEvents.isEmpty else { return }
            // Flushed under the lock so concurrent emits cannot overtake queued events
            let events = RNAdaptyImpl.pendingEvents
            RNAdaptyImpl.pendingEvents.removeAll()
            Log.wrapper.verbose("[RNAdapty] Flushing \(events.count) pending events")
            events.forEach { send($0) }
        }
    }

    // Guarded by pendingLock
    private var listening = false

    // MARK: - Static event forwarder for native UI wrappers

    // Wrapper events that arrived before JS subscribed; guarded by pendingLock
    private static let pendingLock = NSLock()
    private static var pendingEvents: [PendingEvent] = []
    private static let pendingEventsLimit = 32

    private enum PendingEvent {
        case plugin(AdaptyPluginEvent)

        var id: String {
            switch self {
            case let .plugin(event): event.id
            }
        }
    }

    // Number of created instances; guarded by pendingLock
    private static var instanceCount = 0

    // Called synchronously from wrapper event handlers on any thread
    static func emitPluginEvent(_ event: AdaptyPluginEvent) {
        emit(.plugin(event))
    }

    private static func emit(_ event: PendingEvent) {
        pendingLock.lock()
        defer { pendingLock.unlock() }

        let impl = shared
        if let impl, impl.listening, pendingEvents.isEmpty {
            impl.send(event)
            return
        }

        if pendingEvents.count >= pendingEventsLimit {
            let dropped = pendingEvents.removeFirst()
            Log.wrapper.warn("[RNAdapty] Pending events limit reached, dropping: \(dropped.id)")
        }
        pendingEvents.append(event)
        let reason = impl == nil ? "no module instance" : (impl?.listening == true ? "earlier events queued" : "no JS listeners")
        Log.wrapper.verbose("[RNAdapty] Queueing event (\(reason)): \(event.id)")
    }

    // Raw events bypass AdaptyPlugin and the pending queue (the DEBUG trace uses it)
    static func emitRawEvent(_ name: String, _ body: String) {
        pendingLock.lock()
        defer { pendingLock.unlock() }

        if let impl = shared, impl.listening {
            impl.sendEvent(name, body)
        } else {
            Log.customElements.verbose("[RNAdapty] Dropping raw event (no JS listeners)")
        }
    }

    // Public AdaptyPlugin handler path; drops events while nobody listens
    private func handlePluginEvent(_ event: AdaptyPluginEvent) {
        guard hasListeners else { return }
        #if DEBUG
        if AdaptyCustomElementsV1Debug.dropsPluginEvent(event) { return }
        #endif
        send(.plugin(event))
    }

    // Sends without checking listeners; buffer paths call it under pendingLock
    private func send(_ event: PendingEvent) {
        switch event {
        case let .plugin(event):
            Log.wrapper.info("[RNAdapty] Forwarding event: \(event.id)")
            do {
                let eventBody = try event.asAdaptyJsonData.asAdaptyJsonString
                self.sendEvent(event.id, eventBody)
            } catch {
                Log.wrapper.error("[RNAdapty] Serialize error \(event.id): \(error)")
            }
        }
    }

    // MARK: - Handle router

    // `handle` is the main function, that routes calls to a corresponding function
    // and wraps controllers into a `AdaptyContext`
    //
    // Since currently synchronous bridge calls are not production-ready,
    // all functions are considered asynchronous
    @objc(handle:args:completion:)
    public func handle(
        _ method: String,
        args: String,
        completion: @escaping (String) -> Void
    ) {
        #if DEBUG
        // Slot conformance trace latches; raw JSON in, raw JSON out, bypassing AdaptyPlugin
        if method == AdaptyCustomElementsV1Debug.method {
            // Same main-queue order as the custom element calls, so latches order against them.
            DispatchQueue.main.async {
                MainActor.assumeIsolated { completion(AdaptyCustomElementsV1Debug.handle(args)) }
            }
            return
        }
        #endif
        // Custom element calls keep the module queue's order: one hop to main, then a synchronous
        // decode and dispatch (no per-call Task, no off-main decode).
        if AdaptyCustomElementsV1.orderedMethods.contains(method) {
            let json = Data(args.utf8)
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    let reply = AdaptyPlugin.executeCustomElementRequest(
                        method: method,
                        withJson: json
                    )
                    completion((reply ?? .failure(nil)).asAdaptyJsonString)
                }
            }
            return
        }
        Task {
            let response = await AdaptyPlugin.execute(
                method: method,
                withJson: args
            )
            completion(response.asAdaptyJsonString)
        }
    }
}

public final class SwiftAdaptyPluginEventHandler: EventHandler {
    private let onEvent: @Sendable (AdaptyPluginEvent) throws -> Void

    public init(onEvent: @escaping @Sendable (AdaptyPluginEvent) throws -> Void) {
        self.onEvent = onEvent
    }

    public func handle(event: AdaptyPluginEvent) {
        do {
            try onEvent(event)
        } catch {
            Log.wrapper.error("Plugin encoding error: \(error.localizedDescription)")
        }
    }
}

#if DEBUG
import UIKit
@_spi(AdaptyCustomElementsHosting) import AdaptyPlugin

// Debug builds only: latches of the slot conformance trace (design input §4) and the trace stream to JS.
// Driven by RNAdapty.handle("adapty_debug_custom_elements", {"command": ...}). Main thread only.
//
// Commands (`view_id` limits a latch to one view, `host` a bind latch to one host number; absent matches all):
// - trace {enabled}: forward adapter telemetry to JS as `custom_elements_debug_trace` events
// - hold_binds {view_id?, host?} / release_binds: queue Fabric child binds, then replay them in order. A child
//   Fabric removes while held stays queued: its release reports `child_removed` without a bind. Once the
//   session has ended (host gone or closed included), release probes native with the old handle and a fresh
//   view (expected `rejected`)
// - delay_samples {view_id?, count = 1} / release_samples: hold the next measured sizes, then submit them late
// - drop_snapshots {view_id?, count = 1}: drop the next `flow_view_custom_elements_changed` events
// - replace_host {view_id}: a new host incarnation under the same view id; its session ends the old one
// - close_retired {view_id?}: the late close of the replaced incarnations
// - state (RN-held state plus a plugin readout), reset (release everything held, close retired, disarm)
// A closed runtime disarms the latches and drops everything held without replaying it.

@MainActor
enum AdaptyCustomElementsV1Debug {
    nonisolated static let method = "adapty_debug_custom_elements"
    nonisolated static let traceEvent = "custom_elements_debug_trace"
    private nonisolated static let changedEvent = "flow_view_custom_elements_changed"

    private struct Latch {
        var viewId: String?
        var count: Int
        var hostId: Int?

        func matches(_ id: String, hostId bindHostId: Int? = nil) -> Bool {
            (viewId == nil || viewId == id) && (hostId == nil || hostId == bindHostId)
        }
    }

    // The session is kept strongly: a late release probes it even after its host is gone.
    // The host's number is stored for the same reason
    @MainActor
    private final class HeldBind {
        weak var host: AdaptyCustomElementsV1Host?
        let hostId: Int
        let viewId: String
        let session: any PluginElementSession
        let child: UIView
        let marker: AdaptyCustomElementsV1.SlotMarker
        var removed = false

        init(host: AdaptyCustomElementsV1Host, child: UIView, marker: AdaptyCustomElementsV1.SlotMarker) {
            self.host = host
            hostId = host.hostId
            viewId = host.viewId
            session = host.session
            self.child = child
            self.marker = marker
        }
    }

    private struct HeldSample {
        let fields: [String: Any]
        let submit: () -> Void
    }

    private static var isTracing = false
    private static var bindHold: Latch?
    private static var heldBinds: [HeldBind] = []
    private static var sampleDelay: Latch?
    private static var heldSamples: [HeldSample] = []
    private static var snapshotDrop: Latch?
    private static let wrappers = NSHashTable<AdaptyFlowWrapperView>.weakObjects()

    // MARK: - Hooks

    /// Adapter telemetry (already logged), forwarded to JS while tracing
    static func forward(_ event: String, _ fields: () -> [String: Any]) {
        guard isTracing else { return }
        emitTrace(event, fields())
    }

    /// `true`: the bind is queued until `release_binds`
    static func holdsBind(
        _ host: AdaptyCustomElementsV1Host,
        child: UIView,
        marker: AdaptyCustomElementsV1.SlotMarker
    ) -> Bool {
        guard bindHold?.matches(host.viewId, hostId: host.hostId) == true else { return false }
        let held = HeldBind(host: host, child: child, marker: marker)
        heldBinds.append(held)
        host.debugRecordHandle(marker.handle)
        send("v1_debug_bind_held", fields(held, ["token": marker.token, "child": child.tag]))
        return true
    }

    /// Fabric removed a child whose bind is still queued: it stays queued and is never bound
    static func heldBindRemoved(_ child: UIView) {
        for held in heldBinds where held.child === child && !held.removed {
            held.removed = true
            send("v1_debug_bind_child_removed", fields(held, ["child": child.tag]))
        }
    }

    /// `true`: the measured size is held until `release_samples`
    static func holdsSample(
        _ host: AdaptyCustomElementsV1Host,
        handle: String,
        token: Int64,
        size: CGSize,
        submit: @escaping () -> Void
    ) -> Bool {
        guard var latch = sampleDelay, latch.matches(host.viewId) else { return false }
        latch.count -= 1
        sampleDelay = latch.count > 0 ? latch : nil
        let fields = fields(viewId: host.viewId, hostId: host.hostId, handle: handle, [
            "token": token, "w": size.width, "h": size.height, "lw": size.width, "lh": size.height,
        ])
        heldSamples.append(HeldSample(fields: fields, submit: submit))
        send("v1_debug_sample_held", fields)
        return true
    }

    /// `true`: a slot-set event the latch drops before it reaches JS. Slot sets are emitted on main.
    nonisolated static func dropsPluginEvent(_ event: AdaptyPluginEvent) -> Bool {
        guard event.id == changedEvent, Thread.isMainThread else { return false }
        let body = try? event.asAdaptyJsonData.asAdaptyJsonString
        return MainActor.assumeIsolated { dropsSnapshot(body) }
    }

    static func register(_ wrapper: AdaptyFlowWrapperView) {
        wrappers.add(wrapper)
    }

    static func runtimeClosed() {
        bindHold = nil
        sampleDelay = nil
        snapshotDrop = nil
        heldBinds.removeAll()
        heldSamples.removeAll()
        liveWrappers().forEach { $0.debugDropRetired() }
    }

    // MARK: - Commands

    static func handle(_ args: String) -> String {
        let object = (args.data(using: .utf8).flatMap { try? JSONSerialization.jsonObject(with: $0) }) as? [String: Any] ?? [:]
        let viewId = object["view_id"] as? String
        let count = max((object["count"] as? NSNumber)?.intValue ?? 1, 1)
        var result: [String: Any] = [:]
        switch object["command"] as? String {
        case "trace":
            isTracing = (object["enabled"] as? Bool) ?? true
        case "hold_binds":
            bindHold = Latch(viewId: viewId, count: 0, hostId: (object["host"] as? NSNumber)?.intValue)
        case "release_binds":
            bindHold = nil
            result["released"] = releaseBinds()
        case "delay_samples":
            sampleDelay = Latch(viewId: viewId, count: count)
        case "release_samples":
            result["released"] = releaseSamples()
        case "drop_snapshots":
            snapshotDrop = Latch(viewId: viewId, count: count)
        case "replace_host":
            guard let viewId, let wrapper = findWrapper(viewId), let hosts = wrapper.debugReplaceHost() else {
                return json(["error": "no custom element host for view_id \(viewId ?? "nil")"])
            }
            let replaced: [String: Any] = [
                "view_id": viewId, "retired_host": hosts.retired.hostId, "host": orNull(hosts.current?.hostId),
            ]
            result["replaced"] = replaced
            send("v1_debug_host_replaced", replaced)
        case "close_retired":
            let closed = liveWrappers().filter { viewId == nil || $0.viewId as String == viewId }.flatMap { $0.debugCloseRetired() }
            result["closed"] = closed
            send("v1_debug_retired_closed", ["view_id": orNull(viewId), "hosts": closed])
        case "reset":
            bindHold = nil
            sampleDelay = nil
            snapshotDrop = nil
            result["released_binds"] = releaseBinds()
            result["released_samples"] = releaseSamples()
            result["closed"] = liveWrappers().flatMap { $0.debugCloseRetired() }
        case "state":
            break
        case let command:
            return json(["error": "unknown command \(command ?? "nil")"])
        }
        result["state"] = state()
        return json(["success": result])
    }

    // MARK: - Private

    private static func releaseBinds() -> [[String: Any]] {
        let held = heldBinds
        heldBinds.removeAll()
        return held.map { entry in
            let host = entry.host
            let outcome: String
            if !entry.session.isOpen {
                outcome = probe(entry)
            } else if let host, !host.isClosed {
                // Fabric may already reuse a removed child: it is never bound. No probe either: a probe
                // of a live session could displace a live binding
                outcome = entry.removed ? "child_removed" : host.bindReleased(entry.child, marker: entry.marker)
            } else {
                // Gone or closed says nothing about the session: no probe of a live one
                outcome = host == nil ? "host_gone" : "host_closed"
            }
            let fields = fields(entry, [
                "token": entry.marker.token, "child": entry.child.tag, "outcome": outcome,
                "child_removed": entry.removed, "host_closed": host?.isClosed ?? true,
                "session_open": entry.session.isOpen,
            ])
            send("v1_debug_bind_released", fields)
            return fields
        }
    }

    /// `rejected` is the expected answer; an accepted late bind is released at once and reported
    private static func probe(_ entry: HeldBind) -> String {
        guard let binding = entry.session.bind(entry.marker.handle, child: UIView()) else { return "rejected" }
        binding.unbind()
        return "accepted_late"
    }

    private static func releaseSamples() -> Int {
        let held = heldSamples
        heldSamples.removeAll()
        held.forEach { sample in
            sample.submit()
            send("v1_debug_sample_released", sample.fields)
        }
        return held.count
    }

    private static func dropsSnapshot(_ body: String?) -> Bool {
        guard var latch = snapshotDrop,
              let data = body?.data(using: .utf8),
              let event = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let snapshot = event["snapshot"] as? [String: Any],
              let viewId = snapshot["view_id"] as? String,
              latch.matches(viewId)
        else { return false }
        latch.count -= 1
        snapshotDrop = latch.count > 0 ? latch : nil
        send("v1_debug_snapshot_dropped", [
            "view_id": viewId,
            "version": orNull(snapshot["version"]),
            "slots": (snapshot["slots"] as? [Any])?.count ?? 0,
        ])
        return true
    }

    private static func liveWrappers() -> [AdaptyFlowWrapperView] {
        wrappers.allObjects
    }

    private static func findWrapper(_ viewId: String) -> AdaptyFlowWrapperView? {
        liveWrappers().first { $0.viewId as String == viewId && $0.debugHasHost }
    }

    private static func latchState(_ latch: Latch?) -> Any {
        guard let latch else { return NSNull() }
        let value: [String: Any] = ["view_id": orNull(latch.viewId), "count": latch.count, "host": orNull(latch.hostId)]
        return value
    }

    private static func state() -> [String: Any] {
        [
            "tracing": isTracing,
            "hold_binds": latchState(bindHold),
            "held_binds": heldBinds.count,
            "delay_samples": latchState(sampleDelay),
            "held_samples": heldSamples.count,
            "drop_snapshots": latchState(snapshotDrop),
            "hosts": liveWrappers().compactMap(hostState),
            "plugin": pluginState(),
        ]
    }

    /// The current host of a view and its replaced ones; `nil` without any
    private static func hostState(_ wrapper: AdaptyFlowWrapperView) -> [String: Any]? {
        let (current, retired) = wrapper.debugHosts
        guard current != nil || !retired.isEmpty else { return nil }
        var result = hostFields(current)
        result["view_id"] = wrapper.viewId as String
        result["retired"] = retired.map { hostFields($0) }
        return result
    }

    private static func hostFields(_ host: AdaptyCustomElementsV1Host?) -> [String: Any] {
        [
            "host": orNull(host?.hostId),
            "session_open": host?.session.isOpen ?? false,
            "bound": host?.boundCount ?? 0,
            "handles": host?.debugHandles ?? [],
        ]
    }

    /// Best-effort readout of the plugin's session registry (Mirror over AdaptyPlugin internals;
    /// `null` fields when a name changed): routes (each retains its last list),
    /// a pending flush frame, and per session its attachments.
    private static func pluginState() -> [String: Any] {
        let sessions: Any = AdaptyPlugin.customElementSessions
        let routes = mirrorChild(sessions, "routes")
        let routeValues = routes.map { dictionaryValues($0) } ?? []
        var perSession: [[String: Any]] = []
        var attachments = 0
        for route in routeValues {
            guard let session = mirrorChild(route, "session") as? any PluginElementSession else { continue }
            let count = mirrorChild(session, "entries").map { dictionaryValues($0).count } ?? 0
            attachments += count
            perSession.append([
                "view_id": orNull(mirrorChild(route, "viewId")), "open": session.isOpen, "attachments": count,
            ])
        }
        return [
            "routes": orNull(routes.map { Mirror(reflecting: $0).children.count }),
            "frame_pending": mirrorChild(sessions, "cancelFrame") != nil,
            "attachments": attachments,
            "sessions": perSession,
        ]
    }

    /// A stored property (a lazy one included) of `value` or its superclasses; `nil` for an empty optional
    private static func mirrorChild(_ value: Any, _ label: String) -> Any? {
        var mirror: Mirror? = Mirror(reflecting: value)
        while let current = mirror {
            for child in current.children where child.label == label || child.label == "$__lazy_storage_$_" + label {
                return unwrap(child.value)
            }
            mirror = current.superclassMirror
        }
        return nil
    }

    private static func unwrap(_ value: Any) -> Any? {
        let mirror = Mirror(reflecting: value)
        guard mirror.displayStyle == .optional else { return value }
        return mirror.children.first.flatMap { unwrap($0.value) }
    }

    private static func dictionaryValues(_ dictionary: Any) -> [Any] {
        Mirror(reflecting: dictionary).children.compactMap { pair in
            mirrorChild(pair.value, "value") ?? Mirror(reflecting: pair.value).children.dropFirst().first?.value
        }
    }

    private static func fields(viewId: String, hostId: Int, handle: String, _ extra: [String: Any]) -> [String: Any] {
        var result: [String: Any] = ["view_id": viewId, "host": hostId, "handle": handle]
        extra.forEach { result[$0] = $1 }
        return result
    }

    private static func fields(_ entry: HeldBind, _ extra: [String: Any]) -> [String: Any] {
        fields(viewId: entry.viewId, hostId: entry.hostId, handle: entry.marker.handle, extra)
    }

    /// Latch events always reach the log; JS gets them while tracing
    private static func send(_ name: String, _ fields: [String: Any]) {
        Log.customElements.debug("\(name) \(json(fields))")
        emitTrace(name, fields)
    }

    /// `t`: monotonic ms, a diagnostic only
    private static func emitTrace(_ name: String, _ fields: [String: Any]) {
        guard isTracing else { return }
        RNAdaptyImpl.emitRawEvent(traceEvent, json([
            "event": name, "t": ProcessInfo.processInfo.systemUptime * 1000, "fields": fields,
        ]))
    }

    private static func orNull(_ value: Any?) -> Any {
        value ?? NSNull()
    }

    private static func json(_ object: [String: Any]) -> String {
        guard JSONSerialization.isValidJSONObject(object),
              let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
        else { return "{}" }
        return String(decoding: data, as: UTF8.self)
    }
}
#endif

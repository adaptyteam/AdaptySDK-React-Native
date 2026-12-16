#if DEBUG
import UIKit
import AdaptyPlugin
@_spi(AdaptyCustomElementsHosting) import AdaptyPlugin

// Debug builds only: latches of the slot conformance trace (design input §4) and the trace stream to JS.
// Driven by RNAdapty.handle("adapty_debug_custom_elements", {"command": ...}). Main thread only.
//
// Commands (`view_id` limits a latch to one view; absent matches every view):
// - trace {enabled}: forward adapter telemetry to JS as `custom_elements_debug_trace` events
// - hold_binds {view_id?} / release_binds: queue Fabric child binds, then replay them in order
// - delay_samples {view_id?, count = 1} / release_samples: hold the next measured sizes, then submit them late
// - drop_snapshots {view_id?, count = 1}: drop the next `flow_view_custom_elements_changed` events
// - replace_host {view_id}: a new host incarnation under the same view id; the old one stays open
// - close_retired {view_id?}: the late close of the replaced incarnations
// - state, reset (release everything held, close retired, disarm)

@MainActor
enum AdaptyCustomElementsV1Debug {
    nonisolated static let method = "adapty_debug_custom_elements"
    nonisolated static let traceEvent = "custom_elements_debug_trace"
    private nonisolated static let changedEvent = "flow_view_custom_elements_changed"

    private struct Latch {
        var viewId: String?
        var count: Int

        func matches(_ id: String) -> Bool { viewId == nil || viewId == id }
    }

    private struct HeldBind {
        weak var host: AdaptyCustomElementsV1Host?
        let child: UIView
        let marker: AdaptyCustomElementsV1.SlotMarker
        let viewId: String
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
        let viewId = host.session.viewId
        guard bindHold?.matches(viewId) == true else { return false }
        heldBinds.append(HeldBind(host: host, child: child, marker: marker, viewId: viewId))
        event("v1_debug_bind_held", viewId: viewId, key: marker.key, ["token": marker.token, "child": child.tag])
        return true
    }

    /// Fabric removed a child whose bind is still queued: it never binds
    static func dropHeldBind(_ child: UIView) {
        heldBinds.removeAll { held in
            guard held.child === child else { return false }
            event("v1_debug_bind_dropped", viewId: held.viewId, key: held.marker.key, ["child": child.tag])
            return true
        }
    }

    /// `true`: the measured size is held until `release_samples`
    static func holdsSample(
        viewId: String,
        key: SlotKey,
        token: Int64,
        size: CGSize,
        submit: @escaping () -> Void
    ) -> Bool {
        guard var latch = sampleDelay, latch.matches(viewId) else { return false }
        latch.count -= 1
        sampleDelay = latch.count > 0 ? latch : nil
        let fields = fields(viewId: viewId, key: key, [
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
            bindHold = Latch(viewId: viewId, count: 0)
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
            guard let viewId, let wrapper = findWrapper(viewId), let replaced = wrapper.debugReplaceHost() else {
                return json(["error": "no custom element host for view_id \(viewId ?? "nil")"])
            }
            result["replaced"] = replaced
            send("v1_debug_host_replaced", replaced)
        case "close_retired":
            let closed = liveWrappers().filter { viewId == nil || $0.viewId as String == viewId }.flatMap { $0.debugCloseRetired() }
            result["closed"] = closed
            send("v1_debug_retired_closed", ["view_id": orNull(viewId), "epochs": closed])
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
            let outcome: String
            if let host = entry.host {
                outcome = host.bindReleased(entry.child, marker: entry.marker)
            } else {
                outcome = "host_gone"
            }
            let fields = fields(viewId: entry.viewId, key: entry.marker.key, [
                "token": entry.marker.token, "child": entry.child.tag, "outcome": outcome,
            ])
            send("v1_debug_bind_released", fields)
            return fields
        }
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
            "epoch": orNull(snapshot["epoch"]),
            "version": orNull(snapshot["version"]),
            "subscription_id": orNull(event["subscription_id"]),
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
        let value: [String: Any] = ["view_id": orNull(latch.viewId), "count": latch.count]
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
            "hosts": liveWrappers().compactMap { $0.debugState() },
        ]
    }

    private static func fields(viewId: String, key: SlotKey, _ extra: [String: Any] = [:]) -> [String: Any] {
        var result: [String: Any] = ["view_id": viewId, "epoch": key.epoch, "handle": key.handle]
        extra.forEach { result[$0] = $1 }
        return result
    }

    private static func event(_ name: String, viewId: String, key: SlotKey, _ extra: [String: Any]) {
        send(name, fields(viewId: viewId, key: key, extra))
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

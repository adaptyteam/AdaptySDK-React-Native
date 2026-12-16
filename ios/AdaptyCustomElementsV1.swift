import UIKit
@_spi(AdaptyCustomElementsHosting) import AdaptyPlugin
@_spi(AdaptyCustomElementsHosting) import AdaptyUIBuilder

// Custom elements wire v1 (experimental), Fabric only: the native SDK owns the slots, their
// sizing and lifetime. RN renders one <View nativeID="<epoch>:<handle>:<token>"> per slot of the
// snapshot as a child of AdaptyFlowView; this adapter binds it to the slot's native lease and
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
        SlotWire.methodSubscribe, SlotWire.methodUnsubscribe, SlotWire.methodSend, SlotWire.methodSurrender,
    ]

    /// The JS runtime is gone: subscriptions and sessions end, live occurrences fall back
    static func closeRuntime() {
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

    /// nativeID "<epoch>:<handle>:<token>"; nil for any other child
    static func slotMarker(of view: UIView) -> SlotMarker? {
        guard view.responds(to: NSSelectorFromString("nativeId")),
              let nativeId = view.value(forKey: "nativeId") as? String
        else { return nil }
        let parts = nativeId.split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count == 3,
              let epoch = Int64(parts[0]), epoch >= 0,
              isHandle(parts[1]),
              let token = Int64(parts[2]), token >= 0
        else { return nil }
        return SlotMarker(key: SlotKey(epoch: epoch, handle: String(parts[1])), token: token)
    }

    /// A v1 slot marker: the slot's key and the offer token its frame was laid out for
    struct SlotMarker {
        let key: SlotKey
        let token: Int64
    }
}

/// Fabric children of one host incarnation bound to their native slot leases. Main thread only.
///
/// A child is adopted into the lease's mount point on insertion and released on its exact removal.
/// Its committed size and applied token are sampled after every Fabric mounting transaction.
@MainActor
final class AdaptyCustomElementsV1Host {
    private struct Sample: Equatable {
        let size: CGSize
        let token: Int64
    }

    private final class Bound {
        let child: UIView
        let key: SlotKey
        let lease: any AdaptySlotBinding
        var last: Sample?

        init(child: UIView, key: SlotKey, lease: any AdaptySlotBinding) {
            self.child = child
            self.key = key
            self.lease = lease
        }
    }

    let session: any PluginElementSession
    // By child identity, in bind order
    private var bound: [Bound] = []
    /// Order of the samples submitted by this host
    private var sampleSerial = 0
    private(set) var isClosed = false

    init(session: any PluginElementSession) {
        self.session = session
    }

    var boundCount: Int { bound.count }

    /// Binds a slot child; a stale key or a failed insertion leaves it unbound (never mounted elsewhere)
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
        guard let lease = session.beginBinding(marker.key, child: child) else {
            telemetry("v1_bind_rejected", fields(marker.key, ["token": marker.token, "child": child.tag]))
            return false
        }
        let mountPoint = lease.mountPoint
        mountPoint.addSubview(child)
        guard child.superview === mountPoint else {
            lease.releaseBinding()
            telemetry("v1_bind_failed", fields(marker.key, ["token": marker.token, "child": child.tag]))
            return false
        }
        lease.didMount()
        bound.append(Bound(child: child, key: marker.key, lease: lease))
        telemetry("v1_bind", fields(marker.key, ["token": marker.token, "child": child.tag]))
        return true
    }

    #if DEBUG
    /// A bind held by the trace latch, replayed late: the outcome native gave it
    func bindReleased(_ child: UIView, marker: AdaptyCustomElementsV1.SlotMarker) -> String {
        if isClosed { return "host_closed" }
        if find(child) != nil { return "already_bound" }
        return bind(child, marker: marker) ? "bound" : "rejected"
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

    /// Releases every lease; later mounts bind nothing. The session is closed by its setup owner.
    func close() {
        guard !isClosed else { return }
        isClosed = true
        let entries = bound
        bound.removeAll()
        entries.forEach(release)
    }

    private func release(_ entry: Bound) {
        if entry.child.superview === entry.lease.mountPoint { entry.child.removeFromSuperview() }
        entry.lease.releaseBinding()
        telemetry("v1_unbind", fields(entry.key))
    }

    // The committed size and the token it was laid out for (Fabric applies props before layout in
    // one transaction). Native ignores a stale lease, so this only skips unchanged samples.
    private func sample(_ entry: Bound) {
        let child = entry.child
        // Revoked by native (attachment ended or rebound): nothing to report
        guard child.superview === entry.lease.mountPoint else { return }
        let size = child.bounds.size
        // The mount point places the slot: Fabric's origin (e.g. `start: 0` under RTL) is reset
        let center = CGPoint(x: size.width / 2, y: size.height / 2)
        if child.center != center {
            telemetry("v1_slot_origin", fields(entry.key, [
                "x": child.frame.minX, "y": child.frame.minY,
            ]))
            child.center = center
        }
        guard let marker = AdaptyCustomElementsV1.slotMarker(of: child), marker.key == entry.key else { return }
        let sample = Sample(size: size, token: marker.token)
        guard sample != entry.last else { return }
        entry.last = sample
        sampleSerial += 1
        // `lw`/`lh`: logical size (points), as on Android
        telemetry("v1_slot_frame", fields(entry.key, [
            "serial": sampleSerial, "token": marker.token, "w": size.width, "h": size.height,
            "lw": size.width, "lh": size.height,
        ]))
        #if DEBUG
        let lease = entry.lease
        let token = marker.token
        if AdaptyCustomElementsV1Debug.holdsSample(
            viewId: session.viewId,
            key: entry.key,
            token: token,
            size: size,
            submit: { lease.submitMeasuredSize(size, forOffer: token) }
        ) { return }
        #endif
        entry.lease.submitMeasuredSize(size, forOffer: marker.token)
    }

    private func find(_ child: UIView) -> Bound? {
        bound.first { $0.child === child }
    }

    private func fields(_ key: SlotKey, _ extra: [String: Any] = [:]) -> [String: Any] {
        var result: [String: Any] = ["view_id": session.viewId, "epoch": key.epoch, "handle": key.handle]
        extra.forEach { result[$0] = $1 }
        return result
    }
}

@file:Suppress("INVISIBLE_MEMBER", "INVISIBLE_REFERENCE")
@file:OptIn(InternalAdaptyApi::class)

package com.adapty.react

import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.View
import com.adapty.internal.crossplatform.ui.FlowView
import com.adapty.internal.crossplatform.ui.PluginElementSession
import com.adapty.internal.crossplatform.ui.SlotKey
import com.adapty.internal.utils.InternalAdaptyApi
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.modules.core.DeviceEventManagerModule
import org.json.JSONArray
import org.json.JSONObject
import java.lang.ref.WeakReference
import java.util.WeakHashMap

/**
 * Debug source set only: the slot conformance trace latches (design input §4), driven by
 * RNAdapty.handle("adapty_debug_custom_elements", {"command": ...}). Main thread only.
 *
 * Commands (`view_id` limits a latch to one view; absent matches every view):
 * - trace {enabled}: forward adapter telemetry to JS as `custom_elements_debug_trace` events
 * - hold_binds {view_id?, epoch?} / release_binds: queue Fabric child binds, then replay them in order. A child
 *   Fabric removes while held stays queued: its release probes native with the old key (expected `rejected`)
 * - delay_samples {view_id?, count = 1} / release_samples: hold the next measured sizes, then submit them late
 * - drop_snapshots {view_id?, count = 1}: drop the next `flow_view_custom_elements_changed` events
 * - replace_host {view_id}: a new host incarnation under the same view id; the old leases stay open
 * - close_retired {view_id?}: the late close of the replaced incarnations
 * - state (RN-held state plus a plugin readout), reset (release everything held, close retired, disarm)
 */
internal object CustomElementsV1Debug : CustomElementsV1DebugHooks {
    const val METHOD = "adapty_debug_custom_elements"
    const val TRACE_EVENT = "custom_elements_debug_trace"
    private const val CHANGED_EVENT = "flow_view_custom_elements_changed"
    private const val TAG = "AdaptyCustomElements"

    private class Latch(val viewId: String?, var count: Int, val epoch: Long? = null) {
        fun matches(id: String, bindEpoch: Long? = null) = (viewId == null || viewId == id) && (epoch == null || epoch == bindEpoch)
        fun json(): JSONObject = JSONObject().put("view_id", viewId ?: JSONObject.NULL).put("count", count).put("epoch", epoch ?: JSONObject.NULL)
    }

    // The session is kept strongly: a late release probes it even after its host is gone
    private class HeldBind(host: CustomElementsV1Host, val session: PluginElementSession, val child: View, val marker: SlotMarkerV1) {
        val host = WeakReference(host)
        var removed = false
    }

    private class HeldSample(val fields: JSONObject, val submit: () -> Unit)

    private class Retired(val session: PluginElementSession, val host: CustomElementsV1Host)

    private var isTracing = false
    private var bindHold: Latch? = null
    private val heldBinds = ArrayList<HeldBind>()
    private var sampleDelay: Latch? = null
    private val heldSamples = ArrayList<HeldSample>()
    private var snapshotDrop: Latch? = null
    private var context: WeakReference<ReactApplicationContext>? = null
    private var manager: WeakReference<AdaptyFlowViewManager>? = null
    private val retired = WeakHashMap<FlowView, MutableList<Retired>>()

    // region Hooks

    override fun attach(context: ReactApplicationContext) {
        this.context = WeakReference(context)
    }

    override fun attachManager(manager: AdaptyFlowViewManager) {
        this.manager = WeakReference(manager)
    }

    override fun handle(method: String, args: String, promise: Promise): Boolean {
        if (method != METHOD) return false
        UiThreadUtil.runOnUiThread { promise.resolve(handle(args)) }
        return true
    }

    override fun trace(event: String, fields: JSONObject) {
        if (isTracing) emitTrace(event, fields)
    }

    override fun holdsBind(host: CustomElementsV1Host, child: View, marker: SlotMarkerV1): Boolean {
        val viewId = host.session.viewId
        if (bindHold?.matches(viewId, marker.key.epoch) != true) return false
        heldBinds += HeldBind(host, host.session, child, marker)
        send("v1_debug_bind_held", fields(viewId, marker.key).put("token", marker.token).put("child", child.id))
        return true
    }

    override fun childRemoved(child: View) {
        heldBinds.filter { it.child === child && !it.removed }.forEach { held ->
            held.removed = true
            send("v1_debug_bind_child_removed", fields(held.session.viewId, held.marker.key).put("child", child.id))
        }
        // A retired incarnation's lease of this exact child ends with it
        retired.values.flatten().forEach { it.host.unmount(child) }
    }

    override fun viewDropped(view: FlowView) {
        close(view)
    }

    override fun holdsSample(
        host: CustomElementsV1Host,
        key: SlotKey,
        token: Long,
        width: Int,
        height: Int,
        density: Float,
        submit: () -> Unit,
    ): Boolean {
        val viewId = host.session.viewId
        val latch = sampleDelay?.takeIf { it.matches(viewId) } ?: return false
        latch.count -= 1
        if (latch.count <= 0) sampleDelay = null
        val fields = fields(viewId, key).put("token", token).put("w", width).put("h", height)
            .put("lw", (width / density).toDouble()).put("lh", (height / density).toDouble())
        heldSamples += HeldSample(fields, submit)
        send("v1_debug_sample_held", fields)
        return true
    }

    override fun dropsEvent(name: String, data: String): Boolean {
        if (name != CHANGED_EVENT || Looper.myLooper() != Looper.getMainLooper()) return false
        val latch = snapshotDrop ?: return false
        val event = runCatching { JSONObject(data) }.getOrNull() ?: return false
        val snapshot = event.optJSONObject("snapshot") ?: return false
        val viewId = snapshot.optString("view_id")
        if (!latch.matches(viewId)) return false
        latch.count -= 1
        if (latch.count <= 0) snapshotDrop = null
        send(
            "v1_debug_snapshot_dropped",
            JSONObject()
                .put("view_id", viewId)
                .put("epoch", snapshot.opt("epoch") ?: JSONObject.NULL)
                .put("version", snapshot.opt("version") ?: JSONObject.NULL)
                .put("subscription_id", event.opt("subscription_id") ?: JSONObject.NULL)
                .put("slots", snapshot.optJSONArray("slots")?.length() ?: 0),
        )
        return true
    }

    // endregion

    // region Commands

    fun handle(args: String): String {
        val json = runCatching { JSONObject(args) }.getOrElse { JSONObject() }
        val viewId = json.optString("view_id").takeIf { json.has("view_id") && !json.isNull("view_id") }
        val count = json.optInt("count", 1).coerceAtLeast(1)
        val result = JSONObject()
        when (val command = json.optString("command")) {
            "trace" -> isTracing = json.optBoolean("enabled", true)
            "hold_binds" -> bindHold = Latch(viewId, 0, if (json.has("epoch") && !json.isNull("epoch")) json.optLong("epoch") else null)
            "release_binds" -> {
                bindHold = null
                result.put("released", releaseBinds())
            }
            "delay_samples" -> sampleDelay = Latch(viewId, count)
            "release_samples" -> result.put("released", releaseSamples())
            "drop_snapshots" -> snapshotDrop = Latch(viewId, count)
            "replace_host" -> {
                val replaced = viewId?.let(::replaceHost) ?: return error("no custom element host for view_id $viewId")
                result.put("replaced", replaced)
                send("v1_debug_host_replaced", replaced)
            }
            "close_retired" -> {
                val closed = JSONArray(closeRetired(viewId))
                result.put("closed", closed)
                send("v1_debug_retired_closed", JSONObject().put("view_id", viewId ?: JSONObject.NULL).put("epochs", closed))
            }
            "reset" -> {
                bindHold = null
                sampleDelay = null
                snapshotDrop = null
                result.put("released_binds", releaseBinds())
                result.put("released_samples", releaseSamples())
                result.put("closed", JSONArray(closeRetired(null)))
            }
            "state" -> Unit
            else -> return error("unknown command $command")
        }
        result.put("state", state())
        return JSONObject().put("success", result).toString()
    }

    // endregion

    // region Host replacement (through the manager's setup)

    private fun replaceHost(viewId: String): JSONObject? {
        val manager = manager?.get() ?: return null
        val (view, state) = manager.states.entries
            .firstOrNull { (_, state) -> state.applied?.viewId == viewId && state.v1 != null }
            ?.let { it.key to it.value } ?: return null
        val setup = state.applied ?: return null
        val session = state.session ?: return null
        val host = state.v1 ?: return null
        // The leases stay open until close_retired. The plugin closes the session itself when the
        // new setup adopts its own on the same view; it is fenced by then anyway
        state.stopObserving?.invoke()
        state.stopObserving = null
        state.session = null
        state.v1 = null
        retired.getOrPut(view) { mutableListOf() } += Retired(session, host)
        if (!manager.applySetup(view, state, setup)) return null
        return JSONObject()
            .put("view_id", viewId)
            .put("retired_epoch", session.epoch)
            .put("epoch", state.session?.epoch ?: JSONObject.NULL)
    }

    private fun closeRetired(viewId: String?): List<Long> {
        val views = retired.keys.filter { view ->
            viewId == null || manager?.get()?.states?.get(view)?.applied?.viewId == viewId
        }
        return views.flatMap(::close)
    }

    private fun close(view: FlowView): List<Long> {
        val entries = retired.remove(view).orEmpty()
        entries.forEach {
            it.host.close()
            it.session.close()
        }
        return entries.map { it.session.epoch }
    }

    // endregion

    private fun releaseBinds(): JSONArray {
        val held = heldBinds.toList()
        heldBinds.clear()
        val released = JSONArray()
        held.forEach { entry ->
            val host = entry.host.get()
            val outcome = when {
                // Fabric removed the child: only native's answer to the old key matters
                entry.removed || host == null || host.isClosed -> probe(entry)
                host.isBound(entry.child) -> "already_bound"
                host.bind(entry.child, entry.marker) -> "bound"
                else -> "rejected"
            }
            val fields = fields(entry.session.viewId, entry.marker.key)
                .put("token", entry.marker.token)
                .put("child", entry.child.id)
                .put("child_removed", entry.removed)
                .put("host_closed", host?.isClosed ?: true)
                .put("session_open", entry.session.isOpen)
                .put("outcome", outcome)
            send("v1_debug_bind_released", fields)
            released.put(fields)
        }
        return released
    }

    /** `rejected` is the expected answer; an accepted late bind is released at once and reported */
    private fun probe(entry: HeldBind): String {
        val lease = entry.session.beginBinding(entry.marker.key, entry.child) ?: return "rejected"
        lease.releaseBinding()
        return "accepted_late"
    }

    private fun releaseSamples(): Int {
        val held = heldSamples.toList()
        heldSamples.clear()
        held.forEach { sample ->
            sample.submit()
            send("v1_debug_sample_released", sample.fields)
        }
        return held.size
    }

    private fun state(): JSONObject = JSONObject()
        .put("tracing", isTracing)
        .put("hold_binds", bindHold?.json() ?: JSONObject.NULL)
        .put("held_binds", heldBinds.size)
        .put("delay_samples", sampleDelay?.json() ?: JSONObject.NULL)
        .put("held_samples", heldSamples.size)
        .put("drop_snapshots", snapshotDrop?.json() ?: JSONObject.NULL)
        .put("hosts", hosts())
        .put("plugin", pluginState())

    private fun hosts(): JSONArray = JSONArray().apply {
        val states = manager?.get()?.states ?: return@apply
        states.forEach { (view, state) ->
            val old = retired[view].orEmpty()
            if (state.v1 == null && old.isEmpty()) return@forEach
            put(
                JSONObject()
                    .put("view_id", state.applied?.viewId ?: JSONObject.NULL)
                    .put("epoch", state.session?.epoch ?: JSONObject.NULL)
                    .put("session_open", state.session?.isOpen ?: false)
                    .put("bound", state.v1?.boundCount ?: 0)
                    .put("retired", JSONArray(old.map {
                        JSONObject().put("epoch", it.session.epoch).put("session_open", it.session.isOpen).put("bound", it.host.boundCount)
                    })),
            )
        }
    }

    /**
     * Best-effort readout of the plugin's session registry (reflection on crossplatform / adapty-ui
     * internals; `null` fields when a name changed): routes (each retains its last published set),
     * subscriptions, a pending publication frame, and per session its attachments, pending sends
     * and armed readiness deadlines.
     */
    private fun pluginState(): Any {
        val facade = AdaptyCustomElementsV1.sessions() ?: return JSONObject.NULL
        val sessions = field(facade, "sessions") ?: facade
        val routes = field(sessions, "routes") as? Map<*, *>
        val subscriptions = field(sessions, "subscriptions") as? Map<*, *>
        val perSession = JSONArray()
        var attachments = 0
        var pendingSends = 0
        var deadlines = 0
        routes?.values?.forEach { route ->
            val session = route?.let { field(it, "session") } as? PluginElementSession ?: return@forEach
            val entries = (field(session, "entries") as? Map<*, *>)?.values.orEmpty()
            var sends = 0
            var armed = 0
            entries.forEach { entry ->
                val attachment = entry?.let { field(it, "attachment") } ?: return@forEach
                sends += ((field(attachment, "sendQueue")?.let { field(it, "entries") }) as? Collection<*>)?.size ?: 0
                if (field(attachment, "readiness")?.let { field(it, "cancelDeadline") } != null) armed += 1
            }
            attachments += entries.size
            pendingSends += sends
            deadlines += armed
            perSession.put(
                JSONObject()
                    .put("view_id", session.viewId)
                    .put("epoch", session.epoch)
                    .put("open", session.isOpen)
                    .put("attachments", entries.size)
                    .put("pending_sends", sends)
                    .put("deadlines", armed),
            )
        }
        return JSONObject()
            .put("routes", routes?.size ?: JSONObject.NULL)
            .put("subscriptions", subscriptions?.size ?: JSONObject.NULL)
            .put("frame_pending", field(sessions, "cancelFrame") != null)
            .put("attachments", attachments)
            .put("pending_sends", pendingSends)
            .put("deadlines", deadlines)
            .put("sessions", perSession)
    }

    private fun field(target: Any, name: String): Any? {
        var type: Class<*>? = target.javaClass
        while (type != null) {
            val field = type.declaredFields.firstOrNull { it.name == name }
            if (field != null) {
                return try {
                    field.isAccessible = true
                    field.get(target)
                } catch (_: Exception) {
                    null
                }
            }
            type = type.superclass
        }
        return null
    }

    private fun error(message: String): String = JSONObject().put("error", message).toString()

    private fun fields(viewId: String, key: SlotKey): JSONObject =
        JSONObject().put("view_id", viewId).put("epoch", key.epoch).put("handle", key.handle)

    /** Latch events always reach logcat; JS gets them while tracing */
    private fun send(event: String, fields: JSONObject) {
        Log.d(TAG, "$event $fields")
        emitTrace(event, fields)
    }

    /** `t`: monotonic ms, a diagnostic only */
    private fun emitTrace(event: String, fields: JSONObject) {
        if (!isTracing) return
        val context = context?.get()?.takeIf { it.hasActiveReactInstance() } ?: return
        val body = JSONObject().put("event", event).put("t", SystemClock.uptimeMillis()).put("fields", fields)
        runCatching {
            context.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                .emit(TRACE_EVENT, body.toString())
        }
    }
}

@file:Suppress("INVISIBLE_MEMBER", "INVISIBLE_REFERENCE")
@file:OptIn(InternalAdaptyApi::class)

package com.adapty.react

import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.View
import com.adapty.internal.crossplatform.ui.FlowView
import com.adapty.internal.crossplatform.ui.PluginElementSession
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
 * Commands (`view_id` limits a latch to one view, `host` a bind latch to one host number; absent matches all):
 * - trace {enabled}: forward adapter telemetry to JS as `custom_elements_debug_trace` events
 * - hold_binds {view_id?, host?} / release_binds: queue Fabric child binds, then replay them in order. A child
 *   Fabric removes while held stays queued: its release reports `child_removed` without a bind. Once the
 *   session has ended (host gone or closed included), release probes native with the old handle and a fresh
 *   view (expected `rejected`)
 * - delay_samples {view_id?, count = 1} / release_samples: hold the next measured sizes, then submit them late
 * - drop_snapshots {view_id?, count = 1}: drop the next `flow_view_custom_elements_changed` events
 * - replace_host {view_id}: a new host incarnation under the same view id; its session ends the old one
 * - close_retired {view_id?}: the late close of the replaced incarnations
 * - state (RN-held state plus a plugin readout), reset (release everything held, close retired, disarm)
 * A closed runtime disarms the latches and drops everything held without replaying it.
 */
internal object CustomElementsV1Debug : CustomElementsV1DebugHooks {
    const val METHOD = "adapty_debug_custom_elements"
    const val TRACE_EVENT = "custom_elements_debug_trace"
    private const val CHANGED_EVENT = "flow_view_custom_elements_changed"
    private const val TAG = "AdaptyCustomElements"

    private class Latch(val viewId: String?, var count: Int, val hostId: Int? = null) {
        fun matches(id: String, bindHostId: Int? = null) = (viewId == null || viewId == id) && (hostId == null || hostId == bindHostId)
        fun json(): JSONObject = JSONObject().put("view_id", viewId ?: JSONObject.NULL).put("count", count).put("host", hostId ?: JSONObject.NULL)
    }

    // The session is kept strongly: a late release probes it even after its host is gone.
    // The host's number is stored for the same reason
    private class HeldBind(host: CustomElementsV1Host, val session: PluginElementSession, val child: View, val marker: SlotMarkerV1) {
        val host = WeakReference(host)
        val hostId = host.hostId
        val viewId = host.viewId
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
    // Assigned by registration hooks, which may run off main
    @Volatile
    private var context: WeakReference<ReactApplicationContext>? = null
    @Volatile
    private var manager: WeakReference<AdaptyFlowViewManager>? = null
    private val retired = WeakHashMap<FlowView, MutableList<Retired>>()
    /** Every handle a host has bound or held so far, in that order */
    private val handles = WeakHashMap<CustomElementsV1Host, LinkedHashSet<String>>()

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
        if (bindHold?.matches(host.viewId, host.hostId) != true) return false
        val held = HeldBind(host, host.session, child, marker)
        heldBinds += held
        recordHandle(host, marker.handle)
        send("v1_debug_bind_held", fields(held).put("token", marker.token).put("child", child.id))
        return true
    }

    override fun didBind(host: CustomElementsV1Host, handle: String) {
        recordHandle(host, handle)
    }

    override fun childRemoved(child: View) {
        heldBinds.filter { it.child === child && !it.removed }.forEach { held ->
            held.removed = true
            send("v1_debug_bind_child_removed", fields(held).put("child", child.id))
        }
        // A retired incarnation's binding of this exact child ends with it
        retired.values.flatten().forEach { it.host.unmount(child) }
    }

    override fun viewDropped(view: FlowView) {
        close(view)
    }

    override fun runtimeClosed() {
        bindHold = null
        sampleDelay = null
        snapshotDrop = null
        heldBinds.clear()
        heldSamples.clear()
        retired.clear()
    }

    override fun holdsSample(
        host: CustomElementsV1Host,
        handle: String,
        token: Long,
        width: Int,
        height: Int,
        density: Float,
        submit: () -> Unit,
    ): Boolean {
        val latch = sampleDelay?.takeIf { it.matches(host.viewId) } ?: return false
        latch.count -= 1
        if (latch.count <= 0) sampleDelay = null
        val fields = fields(host.viewId, host.hostId, handle).put("token", token).put("w", width).put("h", height)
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
                .put("version", snapshot.opt("version") ?: JSONObject.NULL)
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
            "hold_binds" -> bindHold = Latch(viewId, 0, if (json.has("host") && !json.isNull("host")) json.optInt("host") else null)
            "release_binds" -> {
                bindHold = null
                result.put("released", releaseBinds())
            }
            "delay_samples" -> sampleDelay = Latch(viewId, count)
            "release_samples" -> result.put("released", releaseSamples())
            "drop_snapshots" -> snapshotDrop = Latch(viewId, count)
            "replace_host" -> {
                val replaced = viewId?.let(::replaceHost) ?: return error("no custom element host for view_id $viewId")
                if (replaced.isNull("host")) return error("replace_host: the setup opened no new host for view_id $viewId")
                result.put("replaced", replaced)
                send("v1_debug_host_replaced", replaced)
            }
            "close_retired" -> {
                val closed = JSONArray(closeRetired(viewId))
                result.put("closed", closed)
                send("v1_debug_retired_closed", JSONObject().put("view_id", viewId ?: JSONObject.NULL).put("hosts", closed))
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
        // Out of the state, so the setup does not close them: the new session ends this one at once,
        // the host objects are kept for the late close of close_retired
        state.session = null
        state.v1 = null
        if (!manager.applySetup(view, state, setup)) {
            // Nothing was applied: the host, its session and its observer stay
            state.session = session
            state.v1 = host
            return null
        }
        retired.getOrPut(view) { mutableListOf() } += Retired(session, host)
        return JSONObject()
            .put("view_id", viewId)
            .put("retired_host", host.hostId)
            .put("host", state.v1?.hostId ?: JSONObject.NULL)
    }

    private fun closeRetired(viewId: String?): List<Int> {
        val views = retired.keys.filter { view ->
            viewId == null || manager?.get()?.states?.get(view)?.applied?.viewId == viewId
        }
        return views.flatMap(::close)
    }

    private fun close(view: FlowView): List<Int> {
        val entries = retired.remove(view).orEmpty()
        entries.forEach {
            it.host.close()
            it.session.close()
        }
        return entries.map { it.host.hostId }
    }

    // endregion

    private fun releaseBinds(): JSONArray {
        val held = heldBinds.toList()
        heldBinds.clear()
        val released = JSONArray()
        held.forEach { entry ->
            val host = entry.host.get()
            val outcome = when {
                !entry.session.isOpen -> probe(entry)
                // Gone or closed says nothing about the session: no probe of a live one
                host == null -> "host_gone"
                host.isClosed -> "host_closed"
                // Fabric may already reuse a removed child: it is never bound. No probe either: a probe
                // of a live session could displace a live binding
                entry.removed -> "child_removed"
                host.isBound(entry.child) -> "already_bound"
                host.bind(entry.child, entry.marker) -> "bound"
                else -> "rejected"
            }
            val fields = fields(entry)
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
        val binding = entry.session.bind(entry.marker.handle, View(entry.child.context)) ?: return "rejected"
        binding.unbind()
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
                hostFields(state.v1)
                    .put("view_id", state.applied?.viewId ?: JSONObject.NULL)
                    .put("retired", JSONArray(old.map { hostFields(it.host) })),
            )
        }
    }

    private fun hostFields(host: CustomElementsV1Host?): JSONObject = JSONObject()
        .put("host", host?.hostId ?: JSONObject.NULL)
        .put("session_open", host?.session?.isOpen ?: false)
        .put("bound", host?.boundCount ?: 0)
        .put("handles", JSONArray(host?.let { handles[it] }.orEmpty()))

    private fun recordHandle(host: CustomElementsV1Host, handle: String) {
        handles.getOrPut(host) { LinkedHashSet() } += handle
    }

    /**
     * Best-effort readout of the plugin's session registry (reflection on crossplatform internals;
     * `null` fields when a name changed): routes (each retains its last list),
     * a pending flush frame, and per session its attachments.
     */
    private fun pluginState(): Any {
        val facade = AdaptyCustomElementsV1.sessions() ?: return JSONObject.NULL
        val sessions = field(facade, "sessions") ?: facade
        val routes = field(sessions, "routes") as? Map<*, *>
        val perSession = JSONArray()
        var attachments = 0
        routes?.values?.forEach { route ->
            if (route == null) return@forEach
            val session = field(route, "session") as? PluginElementSession ?: return@forEach
            val count = (field(session, "entries") as? Map<*, *>)?.size ?: 0
            attachments += count
            perSession.put(
                JSONObject()
                    .put("view_id", field(route, "viewId") ?: JSONObject.NULL)
                    .put("open", session.isOpen)
                    .put("attachments", count),
            )
        }
        return JSONObject()
            .put("routes", routes?.size ?: JSONObject.NULL)
            .put("frame_pending", field(sessions, "cancelFrame") != null)
            .put("attachments", attachments)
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

    private fun fields(viewId: String, hostId: Int, handle: String): JSONObject =
        JSONObject().put("view_id", viewId).put("host", hostId).put("handle", handle)

    private fun fields(entry: HeldBind): JSONObject = fields(entry.viewId, entry.hostId, entry.marker.handle)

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

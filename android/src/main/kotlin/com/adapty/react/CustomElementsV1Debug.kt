@file:Suppress("INVISIBLE_MEMBER", "INVISIBLE_REFERENCE")
@file:OptIn(InternalAdaptyApi::class)

package com.adapty.react

import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.View
import com.adapty.internal.crossplatform.ui.SlotKey
import com.adapty.internal.utils.InternalAdaptyApi
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.modules.core.DeviceEventManagerModule
import org.json.JSONArray
import org.json.JSONObject
import java.lang.ref.WeakReference

/** Host side of `replace_host` / `close_retired`, implemented by the flow view manager. */
internal interface CustomElementsV1HostControl {
    /** `null` when no live custom element host has [viewId] */
    fun replaceHost(viewId: String): JSONObject?

    /** Epochs of the closed incarnations */
    fun closeRetired(viewId: String?): List<Long>

    fun hosts(): JSONArray
}

/**
 * Debug builds only: every call site is under `BuildConfig.DEBUG` (a compile-time `false` in a
 * release variant). Latches of the slot conformance trace (design input §4) and the trace stream to
 * JS, driven by RNAdapty.handle("adapty_debug_custom_elements", {"command": ...}). Main thread only.
 *
 * Commands (`view_id` limits a latch to one view; absent matches every view):
 * - trace {enabled}: forward adapter telemetry to JS as `custom_elements_debug_trace` events
 * - hold_binds {view_id?} / release_binds: queue Fabric child binds, then replay them in order
 * - delay_samples {view_id?, count = 1} / release_samples: hold the next measured sizes, then submit them late
 * - drop_snapshots {view_id?, count = 1}: drop the next `flow_view_custom_elements_changed` events
 * - replace_host {view_id}: a new host incarnation under the same view id; the old leases stay open
 * - close_retired {view_id?}: the late close of the replaced incarnations
 * - state, reset (release everything held, close retired, disarm)
 */
internal object CustomElementsV1Debug {
    const val METHOD = "adapty_debug_custom_elements"
    const val TRACE_EVENT = "custom_elements_debug_trace"
    private const val CHANGED_EVENT = "flow_view_custom_elements_changed"
    private const val TAG = "AdaptyCustomElements"

    private class Latch(val viewId: String?, var count: Int) {
        fun matches(id: String) = viewId == null || viewId == id
        fun json(): JSONObject = JSONObject().put("view_id", viewId ?: JSONObject.NULL).put("count", count)
    }

    private class HeldBind(host: CustomElementsV1Host, val child: View, val marker: SlotMarkerV1, val viewId: String) {
        val host = WeakReference(host)
    }

    private class HeldSample(val fields: JSONObject, val submit: () -> Unit)

    var isTracing = false
        private set
    private var bindHold: Latch? = null
    private val heldBinds = ArrayList<HeldBind>()
    private var sampleDelay: Latch? = null
    private val heldSamples = ArrayList<HeldSample>()
    private var snapshotDrop: Latch? = null
    private var context: WeakReference<ReactApplicationContext>? = null
    private var hostControl: WeakReference<CustomElementsV1HostControl>? = null

    fun attach(context: ReactApplicationContext) {
        this.context = WeakReference(context)
    }

    fun attachHostControl(control: CustomElementsV1HostControl) {
        hostControl = WeakReference(control)
    }

    // region Hooks

    /** Adapter telemetry (already logged), forwarded to JS while tracing */
    fun trace(event: String, fields: JSONObject) {
        if (isTracing) emitTrace(event, fields)
    }

    /** `true`: the bind is queued until `release_binds` */
    fun holdsBind(host: CustomElementsV1Host, viewId: String, child: View, marker: SlotMarkerV1): Boolean {
        if (bindHold?.matches(viewId) != true) return false
        heldBinds += HeldBind(host, child, marker, viewId)
        send("v1_debug_bind_held", fields(viewId, marker.key).put("token", marker.token).put("child", child.id))
        return true
    }

    /** Fabric removed a child whose bind is still queued: it never binds */
    fun dropHeldBind(child: View) {
        heldBinds.removeAll { held ->
            (held.child === child).also { dropped ->
                if (dropped) send("v1_debug_bind_dropped", fields(held.viewId, held.marker.key).put("child", child.id))
            }
        }
    }

    /** `true`: the measured size is held until `release_samples` */
    fun holdsSample(
        viewId: String,
        key: SlotKey,
        token: Long,
        width: Int,
        height: Int,
        density: Float,
        submit: () -> Unit,
    ): Boolean {
        val latch = sampleDelay?.takeIf { it.matches(viewId) } ?: return false
        latch.count -= 1
        if (latch.count <= 0) sampleDelay = null
        val fields = fields(viewId, key).put("token", token).put("w", width).put("h", height)
            .put("lw", (width / density).toDouble()).put("lh", (height / density).toDouble())
        heldSamples += HeldSample(fields, submit)
        send("v1_debug_sample_held", fields)
        return true
    }

    /** `true`: a slot-set event the latch drops before it reaches JS. Slot sets are emitted on main. */
    fun dropsEvent(name: String, data: String): Boolean {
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

    /** Answers on the main thread */
    fun handle(args: String, promise: Promise) {
        UiThreadUtil.runOnUiThread { promise.resolve(handle(args)) }
    }

    fun handle(args: String): String {
        val json = runCatching { JSONObject(args) }.getOrElse { JSONObject() }
        val viewId = json.optString("view_id").takeIf { json.has("view_id") && !json.isNull("view_id") }
        val count = json.optInt("count", 1).coerceAtLeast(1)
        val result = JSONObject()
        when (val command = json.optString("command")) {
            "trace" -> isTracing = json.optBoolean("enabled", true)
            "hold_binds" -> bindHold = Latch(viewId, 0)
            "release_binds" -> {
                bindHold = null
                result.put("released", releaseBinds())
            }
            "delay_samples" -> sampleDelay = Latch(viewId, count)
            "release_samples" -> result.put("released", releaseSamples())
            "drop_snapshots" -> snapshotDrop = Latch(viewId, count)
            "replace_host" -> {
                val replaced = viewId?.let { hostControl?.get()?.replaceHost(it) }
                    ?: return error("no custom element host for view_id $viewId")
                result.put("replaced", replaced)
                send("v1_debug_host_replaced", replaced)
            }
            "close_retired" -> {
                val closed = JSONArray(hostControl?.get()?.closeRetired(viewId).orEmpty())
                result.put("closed", closed)
                send("v1_debug_retired_closed", JSONObject().put("view_id", viewId ?: JSONObject.NULL).put("epochs", closed))
            }
            "reset" -> {
                bindHold = null
                sampleDelay = null
                snapshotDrop = null
                result.put("released_binds", releaseBinds())
                result.put("released_samples", releaseSamples())
                result.put("closed", JSONArray(hostControl?.get()?.closeRetired(null).orEmpty()))
            }
            "state" -> Unit
            else -> return error("unknown command $command")
        }
        result.put("state", state())
        return JSONObject().put("success", result).toString()
    }

    // endregion

    private fun releaseBinds(): JSONArray {
        val held = heldBinds.toList()
        heldBinds.clear()
        val released = JSONArray()
        held.forEach { entry ->
            val outcome = entry.host.get()?.bindReleased(entry.child, entry.marker) ?: "host_gone"
            val fields = fields(entry.viewId, entry.marker.key)
                .put("token", entry.marker.token)
                .put("child", entry.child.id)
                .put("outcome", outcome)
            send("v1_debug_bind_released", fields)
            released.put(fields)
        }
        return released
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
        .put("hosts", hostControl?.get()?.hosts() ?: JSONArray())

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

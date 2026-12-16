@file:Suppress("INVISIBLE_MEMBER", "INVISIBLE_REFERENCE")
@file:OptIn(InternalAdaptyApi::class)

package com.adapty.react

import android.util.Log
import android.view.Choreographer
import android.view.View
import android.view.ViewGroup
import com.adapty.internal.crossplatform.ui.CrossplatformUiHelper
import com.adapty.internal.crossplatform.ui.Dependencies.safeInject
import com.adapty.internal.crossplatform.ui.PluginElementSession
import com.adapty.internal.crossplatform.ui.PluginElementSessions
import com.adapty.internal.crossplatform.ui.SlotKey
import com.adapty.internal.utils.InternalAdaptyApi
import com.adapty.ui.AdaptySlotBinding
import com.facebook.react.R
import com.facebook.react.bridge.UiThreadUtil
import org.json.JSONObject

// Custom elements wire v1 (experimental), Fabric only: the native SDK owns the slots, their
// sizing and lifetime. RN renders one <View nativeID="<epoch>:<handle>:<token>"> per slot of the
// snapshot; this adapter binds it to the slot's native lease and reports its committed size.

private const val TELEMETRY_TAG = "AdaptyCustomElements"
private val HANDLE = Regex("^[A-Za-z0-9_-]{1,64}$")

/** Debug-level telemetry: debug builds, or `adb shell setprop log.tag.AdaptyCustomElements DEBUG` */
private inline fun telemetry(event: String, fields: () -> JSONObject) {
    if (BuildConfig.DEBUG || Log.isLoggable(TELEMETRY_TAG, Log.DEBUG)) {
        val json = fields()
        Log.d(TELEMETRY_TAG, "$event $json")
        // The slot conformance trace forwards it to JS
        if (BuildConfig.DEBUG) CustomElementsV1Debug.trace(event, json)
    }
}

internal object AdaptyCustomElementsV1 {
    /** Exported as the `customElementsProtocol` constant; `null` selects the legacy POC path (D5) */
    val protocol: Int? = if (BuildConfig.IS_NEW_ARCHITECTURE_ENABLED) 1 else null

    private val uiHelper: CrossplatformUiHelper? by safeInject<CrossplatformUiHelper>()

    /** The plugin's session façade; main thread only */
    fun sessions(): PluginElementSessions? = uiHelper?.customElementSessions()

    /** The JS runtime is gone: subscriptions and sessions end, live occurrences fall back */
    fun closeRuntime() {
        val close = {
            runCatching { sessions()?.closeRuntime() }
                .onFailure { Log.w(TELEMETRY_TAG, "closeRuntime failed", it) }
            Unit
        }
        // At once on main, so a module torn down on the UI thread leaves nothing for a later frame
        if (UiThreadUtil.isOnUiThread()) close() else UiThreadUtil.runOnUiThread(close)
    }
}

/** A v1 slot marker: the slot's key and the offer token its frame was laid out for. */
internal class SlotMarkerV1(val key: SlotKey, val token: Long)

/** nativeID "<epoch>:<handle>:<token>"; null for any other child (legacy slots included) */
internal fun slotMarkerV1(view: View): SlotMarkerV1? {
    val nativeId = view.getTag(R.id.view_tag_native_id) as? String ?: return null
    val parts = nativeId.split(':')
    if (parts.size != 3) return null
    val epoch = parts[0].toLongOrNull()?.takeIf { it >= 0 } ?: return null
    val handle = parts[1].takeIf(HANDLE::matches) ?: return null
    val token = parts[2].toLongOrNull()?.takeIf { it >= 0 } ?: return null
    return SlotMarkerV1(SlotKey(epoch, handle), token)
}

/**
 * Fabric children of one host incarnation bound to their native slot leases. Main thread only.
 *
 * A child is adopted into the lease's mount point on insertion and released on its exact removal.
 * Its frame and applied token are sampled after every Fabric mount batch and once on the frame
 * after the bind (a pending attach queue drains without a mount completion).
 */
internal class CustomElementsV1Host(
    private val session: PluginElementSession,
    private val postFrame: (() -> Unit) -> (() -> Unit) = ::postNextFrame,
) {
    private enum class Source(val wire: String) { MOUNT("mount"), FALLBACK("fallback") }

    private data class Sample(val width: Int, val height: Int, val token: Long)

    private class Bound(val child: View, val key: SlotKey, val lease: AdaptySlotBinding) {
        var last: Sample? = null
        var sampled = false
        var cancelFirstSample: (() -> Unit)? = null
    }

    // By child identity, in bind order
    private val bound = ArrayList<Bound>()

    var isClosed = false
        private set

    val boundCount: Int get() = bound.size

    /** Binds a slot child; a non-slot child, a stale key or a failed insertion leaves it unbound. */
    fun mount(child: View) {
        if (isClosed || find(child) != null) return
        val marker = slotMarkerV1(child) ?: return
        if (BuildConfig.DEBUG && CustomElementsV1Debug.holdsBind(this, session.viewId, child, marker)) return
        bind(child, marker)
    }

    /** A bind held by the trace latch (debug builds), replayed late: the outcome native gave it */
    fun bindReleased(child: View, marker: SlotMarkerV1): String = when {
        isClosed -> "host_closed"
        find(child) != null -> "already_bound"
        bind(child, marker) -> "bound"
        else -> "rejected"
    }

    /** `true` once bound */
    private fun bind(child: View, marker: SlotMarkerV1): Boolean {
        val lease = session.beginBinding(marker.key, child)
        if (lease == null) {
            telemetry("v1_bind_rejected") { fields(marker.key).put("token", marker.token).put("child", child.id) }
            return false
        }
        val mountPoint = lease.mountPoint
        val inserted = try {
            (child.parent as? ViewGroup)?.removeView(child)
            mountPoint.addView(child)
            child.parent === mountPoint
        } catch (e: Exception) {
            Log.w(TELEMETRY_TAG, "custom element slot insertion failed", e)
            false
        }
        if (!inserted) {
            lease.releaseBinding()
            telemetry("v1_bind_failed") { fields(marker.key).put("token", marker.token).put("child", child.id) }
            return false
        }
        lease.didMount()
        val entry = Bound(child, marker.key, lease)
        bound += entry
        telemetry("v1_bind") { fields(marker.key).put("token", marker.token).put("child", child.id) }
        entry.cancelFirstSample = postFrame {
            entry.cancelFirstSample = null
            if (!entry.sampled && bound.any { it === entry }) sample(entry, Source.FALLBACK)
        }
        return true
    }

    /** Exact-child removal; idempotent. */
    fun unmount(child: View) {
        val entry = find(child) ?: return
        bound.remove(entry)
        release(entry)
    }

    /** A Fabric mount batch has completed. */
    fun didMountItems() {
        bound.toList().forEach { sample(it, Source.MOUNT) }
    }

    /** Releases every lease; later mounts bind nothing. The session is closed by its owner. */
    fun close() {
        if (isClosed) return
        isClosed = true
        val entries = bound.toList()
        bound.clear()
        entries.forEach(::release)
    }

    private fun release(entry: Bound) {
        entry.cancelFirstSample?.invoke()
        entry.cancelFirstSample = null
        val child = entry.child
        if (child.parent === entry.lease.mountPoint) entry.lease.mountPoint.removeView(child)
        entry.lease.releaseBinding()
        telemetry("v1_unbind") { fields(entry.key) }
    }

    // The committed frame and the token it was laid out for (one commit: Fabric applies props
    // before layout). Native ignores a stale lease, so this only skips unchanged samples.
    private fun sample(entry: Bound, source: Source) {
        entry.sampled = true
        val child = entry.child
        // Revoked by native (attachment ended): nothing to report
        if (child.parent !== entry.lease.mountPoint) return
        val width = child.width
        val height = child.height
        // Origin first, before the comparison: the same offset arriving twice is corrected twice
        if (child.left != 0 || child.top != 0) {
            telemetry("v1_slot_origin") {
                fields(entry.key).put("source", source.wire).put("x", child.left).put("y", child.top)
            }
            child.layout(0, 0, width, height)
        }
        val token = slotMarkerV1(child)?.takeIf { it.key == entry.key }?.token ?: return
        val sample = Sample(width, height, token)
        if (sample == entry.last) return
        entry.last = sample
        val density = child.resources.displayMetrics.density
        // `lw`/`lh`: logical size (dp), as on iOS
        telemetry("v1_slot_frame") {
            fields(entry.key).put("source", source.wire).put("token", token).put("w", width).put("h", height)
                .put("lw", (width / density).toDouble()).put("lh", (height / density).toDouble())
        }
        val lease = entry.lease
        if (BuildConfig.DEBUG && CustomElementsV1Debug.holdsSample(session.viewId, entry.key, token, width, height, density) { lease.submitMeasuredSize(width, height, token) }) return
        entry.lease.submitMeasuredSize(width, height, token)
    }

    private fun find(child: View): Bound? = bound.firstOrNull { it.child === child }

    private fun fields(key: SlotKey): JSONObject =
        JSONObject().put("view_id", session.viewId).put("epoch", key.epoch).put("handle", key.handle)
}

private fun postNextFrame(block: () -> Unit): () -> Unit {
    val choreographer = Choreographer.getInstance()
    val callback = Choreographer.FrameCallback { block() }
    choreographer.postFrameCallback(callback)
    return { choreographer.removeFrameCallback(callback) }
}

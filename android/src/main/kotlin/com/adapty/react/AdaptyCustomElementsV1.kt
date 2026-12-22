@file:Suppress("INVISIBLE_MEMBER", "INVISIBLE_REFERENCE")
@file:OptIn(InternalAdaptyApi::class)

package com.adapty.react

import android.util.Log
import android.view.Choreographer
import android.view.View
import com.adapty.internal.crossplatform.ui.CrossplatformUiHelper
import com.adapty.internal.crossplatform.ui.Dependencies.safeInject
import com.adapty.internal.crossplatform.ui.PluginElementSession
import com.adapty.internal.crossplatform.ui.PluginElementSessions
import com.adapty.internal.utils.InternalAdaptyApi
import com.adapty.ui.AdaptySlotBinding
import com.facebook.react.R
import com.facebook.react.bridge.UiThreadUtil
import org.json.JSONObject

// Custom elements wire v1 (experimental), Fabric only: the native SDK owns the slots, their
// sizing and lifetime. RN renders one <View nativeID="<handle>:<token>"> per slot of the
// snapshot; this adapter binds it to its native slot and reports its committed size.

private const val TELEMETRY_TAG = "AdaptyCustomElements"
private val HANDLE = Regex("^[A-Za-z0-9_-]{1,64}$")

/** Debug-level telemetry: debug builds, or `adb shell setprop log.tag.AdaptyCustomElements DEBUG` */
private inline fun telemetry(event: String, fields: () -> JSONObject) {
    if (BuildConfig.DEBUG || Log.isLoggable(TELEMETRY_TAG, Log.DEBUG)) {
        val json = fields()
        Log.d(TELEMETRY_TAG, "$event $json")
        // The slot conformance trace forwards it to JS (debug builds only)
        customElementsV1DebugHooks?.trace(event, json)
    }
}

internal object AdaptyCustomElementsV1 {
    /** Exported as the `customElementsProtocol` constant; `null` yields an ordinary flow (no custom elements) */
    val protocol: Int? = if (BuildConfig.IS_NEW_ARCHITECTURE_ENABLED) 1 else null

    private val uiHelper: CrossplatformUiHelper? by safeInject<CrossplatformUiHelper>()

    /** The plugin's session façade; main thread only */
    fun sessions(): PluginElementSessions? = uiHelper?.customElementSessions()

    /** The JS runtime is gone: its sessions end, live occurrences fall back */
    fun closeRuntime() {
        val close = {
            customElementsV1DebugHooks?.runtimeClosed()
            runCatching { sessions()?.closeRuntime() }
                .onFailure { Log.w(TELEMETRY_TAG, "closeRuntime failed", it) }
            Unit
        }
        // At once on main, so a module torn down on the UI thread leaves nothing for a later frame
        if (UiThreadUtil.isOnUiThread()) close() else UiThreadUtil.runOnUiThread(close)
    }
}

/** A v1 slot marker: the slot's handle and the offer token its frame was laid out for. */
internal class SlotMarkerV1(val handle: String, val token: Long)

/** nativeID "<handle>:<token>"; null for any other child */
internal fun slotMarkerV1(view: View): SlotMarkerV1? {
    val nativeId = view.getTag(R.id.view_tag_native_id) as? String ?: return null
    val parts = nativeId.split(':')
    if (parts.size != 2) return null
    val handle = parts[0].takeIf(HANDLE::matches) ?: return null
    val token = parts[1].toLongOrNull()?.takeIf { it >= 0 } ?: return null
    return SlotMarkerV1(handle, token)
}

/**
 * Fabric children of one host incarnation bound to their native slots. Main thread only.
 *
 * A child is bound into its slot on insertion and unbound on its exact removal.
 * Its frame and applied token are sampled after every Fabric mount batch and once on the frame
 * after the bind (a pending attach queue drains without a mount completion).
 */
internal class CustomElementsV1Host(
    val viewId: String,
    val session: PluginElementSession,
    private val postFrame: (() -> Unit) -> (() -> Unit) = ::postNextFrame,
) {
    private enum class Source(val wire: String) { MOUNT("mount"), FALLBACK("fallback") }

    private data class Sample(val width: Int, val height: Int, val token: Long)

    private class Bound(val child: View, val handle: String, val binding: AdaptySlotBinding) {
        var last: Sample? = null
        var sampled = false
        var cancelFirstSample: (() -> Unit)? = null
    }

    /** Number of this host object, from 1; a trace field only, the SDK never sees it */
    val hostId: Int = ++lastHostId

    // By child identity, in bind order
    private val bound = ArrayList<Bound>()

    var isClosed = false
        private set

    /** Children bound right now; native may have revoked a record's binding already */
    val boundCount: Int get() = bound.count { it.binding.isBound }

    /** Binds a slot child; a non-slot child, a stale handle or a failed insertion leaves it unbound. */
    fun mount(child: View) {
        if (isClosed || find(child) != null) return
        val marker = slotMarkerV1(child) ?: return
        if (customElementsV1DebugHooks?.holdsBind(this, child, marker) == true) return
        bind(child, marker)
    }

    fun isBound(child: View): Boolean = find(child) != null

    /** `true` once bound; the debug trace replays a held bind through it */
    fun bind(child: View, marker: SlotMarkerV1): Boolean {
        val binding = session.bind(marker.handle, child)
        if (binding == null) {
            telemetry("v1_bind_rejected") { fields(marker.handle).put("token", marker.token).put("child", child.id) }
            return false
        }
        val entry = Bound(child, marker.handle, binding)
        bound += entry
        customElementsV1DebugHooks?.didBind(this, marker.handle)
        telemetry("v1_bind") { fields(marker.handle).put("token", marker.token).put("child", child.id) }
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

    /** Unbinds every child; later mounts bind nothing. The view manager closes the session. */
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
        // One failing release must not strand the other bindings and the session
        runCatching { entry.binding.unbind() }
            .onFailure { Log.w(TELEMETRY_TAG, "unbind failed", it) }
        telemetry("v1_unbind") { fields(entry.handle) }
    }

    // The committed frame and the token it was laid out for (one commit: Fabric applies props
    // before layout). Native ignores a stale binding, so this only skips unchanged samples.
    private fun sample(entry: Bound, source: Source) {
        entry.sampled = true
        val child = entry.child
        // Revoked by native (slot ended or rebound): nothing to report
        if (!entry.binding.isBound) return
        // The child already names another slot: it is not this record's to touch
        val token = slotMarkerV1(child)?.takeIf { it.handle == entry.handle }?.token ?: return
        val width = child.width
        val height = child.height
        // Origin first, before the comparison: the same offset arriving twice is corrected twice
        if (child.left != 0 || child.top != 0) {
            telemetry("v1_slot_origin") {
                fields(entry.handle).put("source", source.wire).put("x", child.left).put("y", child.top)
            }
            child.layout(0, 0, width, height)
        }
        val sample = Sample(width, height, token)
        if (sample == entry.last) return
        entry.last = sample
        val density = child.resources.displayMetrics.density
        // `lw`/`lh`: logical size (dp), as on iOS
        telemetry("v1_slot_frame") {
            fields(entry.handle).put("source", source.wire).put("token", token).put("w", width).put("h", height)
                .put("lw", (width / density).toDouble()).put("lh", (height / density).toDouble())
        }
        val binding = entry.binding
        if (customElementsV1DebugHooks?.holdsSample(this, entry.handle, token, width, height, density) { binding.submitMeasuredSize(width, height, token) } == true) return
        binding.submitMeasuredSize(width, height, token)
    }

    private fun find(child: View): Bound? = bound.firstOrNull { it.child === child }

    private fun fields(handle: String): JSONObject =
        JSONObject().put("view_id", viewId).put("host", hostId).put("handle", handle)

    private companion object {
        private var lastHostId = 0
    }
}

private fun postNextFrame(block: () -> Unit): () -> Unit {
    val choreographer = Choreographer.getInstance()
    val callback = Choreographer.FrameCallback { block() }
    choreographer.postFrameCallback(callback)
    return { choreographer.removeFrameCallback(callback) }
}

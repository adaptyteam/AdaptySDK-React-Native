@file:Suppress("INVISIBLE_MEMBER", "INVISIBLE_REFERENCE")
@file:OptIn(InternalAdaptyApi::class)

package com.adapty.react

import android.view.View
import com.adapty.internal.crossplatform.ui.FlowView
import com.adapty.internal.utils.InternalAdaptyApi
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import org.json.JSONObject

/**
 * Seam of the slot conformance trace latches (design input §4). The debug source set implements
 * it (src/debug/kotlin) and binds `customElementsV1DebugHooks` to that implementation; the release
 * source set binds it to `null` (src/release/kotlin), so a release build carries no latch code.
 * Main thread only.
 */
internal interface CustomElementsV1DebugHooks {
    fun attach(context: ReactApplicationContext)

    fun attachManager(manager: AdaptyFlowViewManager)

    /** `true` when [method] is the debug method; the reply goes to [promise] */
    fun handle(method: String, args: String, promise: Promise): Boolean

    /** Adapter telemetry, already logged */
    fun trace(event: String, fields: JSONObject)

    /** `true`: the bind is held */
    fun holdsBind(host: CustomElementsV1Host, child: View, marker: SlotMarkerV1): Boolean

    /** [host] has bound a child to the slot [handle] */
    fun didBind(host: CustomElementsV1Host, handle: String)

    /** `true`: the measured size is held; [submit] delivers it later */
    fun holdsSample(host: CustomElementsV1Host, handle: String, token: Long, width: Int, height: Int, density: Float, submit: () -> Unit): Boolean

    /** `true`: the plugin event never reaches JS */
    fun dropsEvent(name: String, data: String): Boolean

    /** Fabric removed [child] from a flow view */
    fun childRemoved(child: View)

    /** The flow view is dropped */
    fun viewDropped(view: FlowView)

    /** The JS runtime is gone: forget the latches and everything held */
    fun runtimeClosed()
}

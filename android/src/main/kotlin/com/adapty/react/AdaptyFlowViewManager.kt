@file:Suppress("INVISIBLE_MEMBER", "INVISIBLE_REFERENCE")
@file:OptIn(InternalAdaptyApi::class)

package com.adapty.react

import android.view.View
import java.util.WeakHashMap
import androidx.lifecycle.ViewModelStoreOwner
import com.adapty.internal.crossplatform.ui.Dependencies.safeInject
import com.adapty.internal.crossplatform.ui.FlowUiManager
import com.adapty.internal.crossplatform.ui.FlowView
import com.adapty.internal.crossplatform.ui.PluginElementSession
import com.adapty.internal.utils.InternalAdaptyApi
import com.facebook.react.bridge.ReadableArray
import com.facebook.react.bridge.ReadableType
import com.facebook.react.bridge.UIManager
import com.facebook.react.bridge.UIManagerListener
import com.facebook.react.common.annotations.UnstableReactNativeAPI
import com.facebook.react.uimanager.UIManagerHelper
import com.facebook.react.uimanager.common.UIManagerType
import com.facebook.react.uimanager.ViewGroupManager
import com.facebook.react.uimanager.ThemedReactContext
import com.facebook.react.uimanager.annotations.ReactProp
import com.facebook.react.modules.core.DeviceEventManagerModule
import org.json.JSONArray
import org.json.JSONObject

@OptIn(UnstableReactNativeAPI::class)
class AdaptyFlowViewManager : ViewGroupManager<FlowView>() {

    /** Props that make up one native setup; applied together after a props transaction */
    private data class Setup(val viewId: String, val flowJson: String, val types: Set<String>)

    /** Closed on drop or re-setup; late SDK callbacks of that setup then skip registration and show */
    private class SetupToken {
        @Volatile
        var isActive = true
            private set

        fun close() {
            isActive = false
        }
    }

    private class ViewState {
        var viewId: String? = null
        var flowJson: String? = null
        var types: Set<String> = emptySet()
        var applied: Setup? = null
        /** viewId or flowJson applied in the current props transaction (Fabric re-sends both on an Activity reveal) */
        var setupPropsApplied = false
        /** Re-run of an ordinary flow requested by a prop application and not applied yet (no Activity) */
        var rerunPending = false
        /** Looks the owner up again on window attachment while a setup is pending, as dev's view.post */
        var attachRetry: View.OnAttachStateChangeListener? = null
        /** Legacy POC host this view opened; closed by identity so a newer host with the same view id survives */
        var host: CustomElementHost? = null
        /** v1: the plugin session this view opened (one host incarnation) and its Fabric child leases */
        var session: PluginElementSession? = null
        var v1: CustomElementsV1Host? = null
        /** Debug builds: earlier incarnations kept open by the trace's host replacement until closed */
        val retired = mutableListOf<Pair<PluginElementSession, CustomElementsV1Host>>()
        var token: SetupToken? = null
        /** Removes the mount listener (and the legacy host width listener) of the applied setup */
        var stopObserving: (() -> Unit)? = null
        // RN children are custom element slots; they live inside the flow, not in FlowView.
        // Fabric sees this logical list until removeViewAt
        val children = mutableListOf<View>()
    }

    private val flowUiManager: FlowUiManager? by safeInject<FlowUiManager>()

    private val states = WeakHashMap<FlowView, ViewState>()

    // Slot conformance trace (debug builds); held here, the debug object keeps it weakly
    private val debugHostControl = if (BuildConfig.DEBUG) DebugHostControl().also { CustomElementsV1Debug.attachHostControl(it) } else null

    private fun state(view: FlowView): ViewState = states.getOrPut(view) { ViewState() }

    override fun getName(): String = "AdaptyFlowView"

    override fun createViewInstance(reactContext: ThemedReactContext): FlowView {
        return FlowView(reactContext).apply {
            id = View.generateViewId()
        }
    }

    override fun onDropViewInstance(view: FlowView) {
        val state = states.remove(view)
        state?.attachRetry?.let(view::removeOnAttachStateChangeListener)
        // Retry, token and host closed first: late callbacks and re-attaches cannot set up or register anything
        state?.token?.close()
        state?.stopObserving?.invoke()
        // v1: leases released, then the session ends (its attachments retire); clearFlowView then
        // releases the kept hosted hosts
        state?.v1?.close()
        state?.session?.close()
        if (BuildConfig.DEBUG && state != null) debugHostControl?.close(state)
        state?.host?.let(AdaptyCustomElementSlots::close)
        // Clears view model data and the platform view entry this view registered
        flowUiManager?.clearFlowView(view)
        super.onDropViewInstance(view)
    }

    @ReactProp(name = "viewId")
    fun setViewId(view: FlowView, id: String?) {
        val state = state(view)
        state.viewId = id
        state.setupPropsApplied = true
    }

    @ReactProp(name = "flowJson")
    fun setFlowJson(view: FlowView, json: String?) {
        if (json.isNullOrEmpty()) return
        val state = state(view)
        state.flowJson = json
        state.setupPropsApplied = true
    }

    @ReactProp(name = "customElementTypes")
    fun setCustomElementTypes(view: FlowView, types: ReadableArray?) {
        state(view).types = types?.let { array ->
            (0 until array.size())
                .filter { array.getType(it) == ReadableType.String }
                .mapNotNull { array.getString(it)?.takeIf(String::isNotEmpty) }
                .toSet()
        }.orEmpty()
    }

    override fun onAfterUpdateTransaction(view: FlowView) {
        super.onAfterUpdateTransaction(view)
        val state = state(view)
        if (state.setupPropsApplied) state.rerunPending = true
        state.setupPropsApplied = false
        applyPendingSetup(view, state)
    }

    /** Applies a due setup; without an Activity it stays pending for the next transaction or attachment */
    private fun applyPendingSetup(view: FlowView, state: ViewState) {
        val setup = Setup(state.viewId ?: return, state.flowJson ?: return, state.types)
        // As in dev, an ordinary flow re-runs its setup on every viewId / flowJson application;
        // a custom element flow re-runs only on a change, keeping its host and slots
        val rerun = state.rerunPending && setup.types.isEmpty()
        if (setup == state.applied && !rerun) {
            state.rerunPending = false
            cancelAttachRetry(view, state)
            return
        }
        if (setupView(view, state, setup)) {
            state.rerunPending = false
            cancelAttachRetry(view, state)
        } else if (state.attachRetry == null) {
            val retry = object : View.OnAttachStateChangeListener {
                override fun onViewAttachedToWindow(v: View) {
                    if (states[view] === state) applyPendingSetup(view, state)
                }

                override fun onViewDetachedFromWindow(v: View) = Unit
            }
            state.attachRetry = retry
            view.addOnAttachStateChangeListener(retry)
        }
    }

    private fun cancelAttachRetry(view: FlowView, state: ViewState) {
        state.attachRetry?.let(view::removeOnAttachStateChangeListener)
        state.attachRetry = null
    }

    override fun addView(parent: FlowView, child: View, index: Int) {
        val children = state(parent).children
        children.add(index.coerceIn(0, children.size), child)
        mountSlot(parent, child)
    }

    override fun getChildCount(parent: FlowView): Int = states[parent]?.children?.size ?: 0

    override fun getChildAt(parent: FlowView, index: Int): View? = states[parent]?.children?.getOrNull(index)

    override fun removeViewAt(parent: FlowView, index: Int) {
        val children = states[parent]?.children ?: return
        if (index !in children.indices) return
        unmountSlot(parent, children.removeAt(index))
    }

    override fun removeView(parent: FlowView, view: View) {
        val children = states[parent]?.children ?: return
        val index = children.indexOfFirst { it === view }
        if (index >= 0) unmountSlot(parent, children.removeAt(index))
    }

    override fun removeAllViews(parent: FlowView) {
        val children = states[parent]?.children ?: return
        val removed = children.toList()
        children.clear()
        removed.forEach { unmountSlot(parent, it) }
    }

    // v1: binds to the live slot lease of its key. Legacy: binds only to an attached instance with
    // the same attach_seq. A late insert of an old slot stays unbound
    private fun mountSlot(parent: FlowView, child: View) {
        val state = states[parent] ?: return
        state.v1?.let { v1 ->
            v1.mount(child)
            return
        }
        val viewId = state.applied?.viewId ?: return
        val slotId = customElementSlotId(child) ?: return
        val instanceId = slotId.instanceId ?: return
        AdaptyCustomElementSlots.bind(child, viewId, instanceId, slotId.attachSeq)
    }

    // Idempotent: unbinds only if the instance (v1: the lease) still holds this exact child
    private fun unmountSlot(parent: FlowView, child: View) {
        val state = states[parent] ?: return
        if (BuildConfig.DEBUG) debugHostControl?.unmount(state, child)
        state.v1?.let { v1 ->
            v1.unmount(child)
            return
        }
        val viewId = state.applied?.viewId ?: return
        val instanceId = customElementSlotId(child)?.instanceId ?: return
        AdaptyCustomElementSlots.unbind(child, viewId, instanceId)
    }

    /** Slot samples after every Fabric mount batch */
    private fun observeMounts(reactContext: ThemedReactContext, didMount: () -> Unit): () -> Unit {
        val uiManager = UIManagerHelper.getUIManager(reactContext, UIManagerType.FABRIC)
        val mountListener = object : UIManagerListener {
            override fun willDispatchViewUpdates(uiManager: UIManager) = Unit
            override fun willMountItems(uiManager: UIManager) = Unit
            override fun didMountItems(uiManager: UIManager) = didMount()
            override fun didDispatchMountItems(uiManager: UIManager) = Unit
            override fun didScheduleMountItems(uiManager: UIManager) = Unit
        }
        uiManager?.addUIManagerEventListener(mountListener)
        return { uiManager?.removeUIManagerEventListener(mountListener) }
    }

    /** Legacy POC: host width from every layout of the flow view, plus the mount samples */
    private fun observe(view: FlowView, reactContext: ThemedReactContext, host: CustomElementHost): () -> Unit {
        host.updateWidth(view.width)
        val widthListener = View.OnLayoutChangeListener { _, left, _, right, _, _, _, _, _ ->
            host.updateWidth(right - left)
        }
        view.addOnLayoutChangeListener(widthListener)
        val stopMounts = observeMounts(reactContext, host::didMount)
        return {
            view.removeOnLayoutChangeListener(widthListener)
            stopMounts()
        }
    }

    /** Returns false when nothing was applied; the setup then stays pending */
    private fun setupView(view: FlowView, state: ViewState, setup: Setup): Boolean {
        val reactContext = view.context as? ThemedReactContext ?: return false
        // As in dev: the SDK pins lifecycle and saved state to this owner and keeps its own view model store.
        // Resolved before the previous setup is closed
        val activityOwner = reactContext.currentActivity as? ViewModelStoreOwner ?: return false
        val flowUiManager = flowUiManager ?: return false

        state.token?.close()
        state.stopObserving?.invoke()
        state.stopObserving = null
        state.v1?.close()
        state.v1 = null
        state.session?.close()
        state.session = null
        state.host?.let(AdaptyCustomElementSlots::close)
        state.host = null
        state.applied = setup
        val token = SetupToken().also { state.token = it }

        // Detach events can fire from onDetachedFromWindow while the React instance is going away
        val emit: RawEventEmitter = emit@{ eventId, eventData ->
            if (!reactContext.hasActiveReactInstance()) return@emit
            runCatching {
                reactContext.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                    .emit(eventId, eventData)
            }
        }
        val viewId = setup.viewId
        val onEvent = { eventViewId: String, eventId: String, eventData: String ->
            if (eventViewId == viewId) emit(eventId, eventData)
        }

        if (setup.types.isNotEmpty() && AdaptyCustomElementsV1.protocol != null) {
            // v1 (JS reads the same protocol constant): the plugin owns the slots. No session
            // (façade unavailable) is the ordinary flow with the app's resolver
            val session = AdaptyCustomElementsV1.sessions()
                ?.openForSetup(setup.viewId, setup.types, AdaptyCustomElementsV1.protocol)
            if (session != null) {
                val v1 = CustomElementsV1Host(session)
                state.session = session
                state.v1 = v1
                state.stopObserving = observeMounts(reactContext, v1::didMountItems)
            }
            flowUiManager.setupFlowView(
                view,
                activityOwner,
                setup.flowJson,
                viewId,
                session,
                onEvent,
                { token.isActive },
            )
            return true
        }

        // Legacy POC path; an empty type set keeps the app's global resolver
        val resolver = setup.types.takeIf { it.isNotEmpty() }?.let { types ->
            val host = AdaptyCustomElementSlots.open(viewId, types, emit)
            state.host = host
            state.stopObserving = observe(view, reactContext, host)
            AdaptyRNCustomElementsResolver(host)
        }

        flowUiManager.setupFlowView(
            view,
            activityOwner,
            setup.flowJson,
            viewId,
            onEvent,
            resolver,
            { token.isActive },
        )
        return true
    }

    /** Debug builds only: the trace's host replacement under the same view id */
    private inner class DebugHostControl : CustomElementsV1HostControl {
        override fun replaceHost(viewId: String): JSONObject? {
            val (view, state) = states.entries
                .firstOrNull { (_, state) -> state.applied?.viewId == viewId && state.v1 != null }
                ?.let { it.key to it.value } ?: return null
            val setup = state.applied ?: return null
            val session = state.session ?: return null
            val v1 = state.v1 ?: return null
            // The leases stay open until closeRetired; the plugin closes the session itself when the
            // new setup adopts its own on the same view (it is fenced by then anyway)
            state.stopObserving?.invoke()
            state.stopObserving = null
            state.retired += session to v1
            state.session = null
            state.v1 = null
            if (!setupView(view, state, setup)) return null
            return JSONObject()
                .put("view_id", viewId)
                .put("retired_epoch", session.epoch)
                .put("epoch", state.session?.epoch ?: JSONObject.NULL)
        }

        override fun closeRetired(viewId: String?): List<Long> =
            states.values
                .filter { viewId == null || it.applied?.viewId == viewId }
                .flatMap { close(it) }

        override fun hosts(): JSONArray = JSONArray().apply {
            states.values.filter { it.v1 != null || it.retired.isNotEmpty() }.forEach { state ->
                put(
                    JSONObject()
                        .put("view_id", state.applied?.viewId ?: JSONObject.NULL)
                        .put("epoch", state.session?.epoch ?: JSONObject.NULL)
                        .put("bound", state.v1?.boundCount ?: 0)
                        .put("retired", JSONArray(state.retired.map { (session, v1) ->
                            JSONObject().put("epoch", session.epoch).put("bound", v1.boundCount)
                        })),
                )
            }
        }

        fun close(state: ViewState): List<Long> {
            val retired = state.retired.toList()
            state.retired.clear()
            retired.forEach { (session, v1) ->
                v1.close()
                session.close()
            }
            return retired.map { it.first.epoch }
        }

        /** A removed child never binds late; a child bound by a retired incarnation is released */
        fun unmount(state: ViewState, child: View) {
            if (BuildConfig.DEBUG) CustomElementsV1Debug.dropHeldBind(child)
            state.retired.forEach { (_, v1) -> v1.unmount(child) }
        }
    }
}

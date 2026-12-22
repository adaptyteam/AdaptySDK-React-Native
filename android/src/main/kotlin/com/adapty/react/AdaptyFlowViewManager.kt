@file:Suppress("INVISIBLE_MEMBER", "INVISIBLE_REFERENCE")
@file:OptIn(InternalAdaptyApi::class)

package com.adapty.react

import android.util.Log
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

private const val TAG = "AdaptyFlowView"

@OptIn(UnstableReactNativeAPI::class)
class AdaptyFlowViewManager : ViewGroupManager<FlowView>() {

    /** Props that make up one native setup; applied together after a props transaction */
    internal data class Setup(val viewId: String, val flowJson: String, val types: Set<String>)

    /** Closed on drop or re-setup; late SDK callbacks of that setup then skip registration and show */
    internal class SetupToken {
        @Volatile
        var isActive = true
            private set

        fun close() {
            isActive = false
        }
    }

    // Internal for the debug trace latches (debug source set)
    internal class ViewState {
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
        /** v1: the plugin session this view opened (one host incarnation) and its bound Fabric children */
        var session: PluginElementSession? = null
        var v1: CustomElementsV1Host? = null
        var token: SetupToken? = null
        /** Removes the mount listener of the applied setup */
        var stopObserving: (() -> Unit)? = null
        // RN children are custom element slots; they live inside the flow, not in FlowView.
        // Fabric sees this logical list until removeViewAt
        val children = mutableListOf<View>()
    }

    private val flowUiManager: FlowUiManager? by safeInject<FlowUiManager>()

    internal val states = WeakHashMap<FlowView, ViewState>()

    init {
        // Slot conformance trace latches: debug builds only (null in release)
        customElementsV1DebugHooks?.attachManager(this)
    }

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
        // Retry and token closed first: late callbacks and re-attaches cannot set up or register anything
        state?.token?.close()
        state?.stopObserving?.invoke()
        // v1: children unbound, then the session closes, which releases its slots
        state?.v1?.close()
        runCatching { state?.session?.close() }
            .onFailure { Log.w(TAG, "session close failed", it) }
        customElementsV1DebugHooks?.viewDropped(view)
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

    // Binds to the live slot of its handle; a late insert of an old slot stays unbound
    private fun mountSlot(parent: FlowView, child: View) {
        states[parent]?.v1?.mount(child)
    }

    // Idempotent: unbinds only the binding of this exact child
    private fun unmountSlot(parent: FlowView, child: View) {
        val state = states[parent] ?: return
        customElementsV1DebugHooks?.childRemoved(child)
        state.v1?.unmount(child)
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

    /** A new setup of [view]; the debug trace latches re-run it to replace a host under its view id */
    internal fun applySetup(view: FlowView, state: ViewState, setup: Setup): Boolean = setupView(view, state, setup)

    /** The prerequisites of [setupView]; `false`: it would apply nothing */
    internal fun canSetUp(view: FlowView): Boolean =
        (view.context as? ThemedReactContext)?.currentActivity is ViewModelStoreOwner && flowUiManager != null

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
        runCatching { state.session?.close() }
            .onFailure { Log.w(TAG, "session close failed", it) }
        state.session = null
        state.applied = setup
        val token = SetupToken().also { state.token = it }

        // Detach events can fire from onDetachedFromWindow while the React instance is going away
        val viewId = setup.viewId
        val onEvent = onEvent@{ eventViewId: String, eventId: String, eventData: String ->
            if (eventViewId != viewId || !reactContext.hasActiveReactInstance()) return@onEvent
            runCatching {
                reactContext.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                    .emit(eventId, eventData)
            }
            Unit
        }

        // v1 (JS reads the same protocol constant): the plugin owns the slots. No session (no types,
        // no protocol, façade unavailable) is the ordinary flow; the app's global resolver applies
        val session = if (AdaptyCustomElementsV1.protocol != null) {
            AdaptyCustomElementsV1.sessions()?.open(viewId, setup.types)
        } else {
            null
        }
        if (session != null) {
            val v1 = CustomElementsV1Host(viewId, session)
            state.session = session
            state.v1 = v1
            state.stopObserving = observeMounts(reactContext, v1::didMountItems)
        }
        flowUiManager.setupFlowView(
            view,
            activityOwner,
            setup.flowJson,
            viewId,
            onEvent,
            session?.resolver,
            { token.isActive && session?.isOpen != false },
        )
        return true
    }
}

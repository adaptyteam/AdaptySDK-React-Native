@file:Suppress("INVISIBLE_MEMBER", "INVISIBLE_REFERENCE")

package com.adapty.react

import android.view.View
import java.util.WeakHashMap
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.ViewModelStoreOwner
import androidx.lifecycle.setViewTreeViewModelStoreOwner
import com.adapty.internal.crossplatform.ui.Dependencies.safeInject
import com.adapty.internal.crossplatform.ui.FlowUiManager
import com.adapty.internal.crossplatform.ui.FlowView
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

@OptIn(UnstableReactNativeAPI::class)
class AdaptyFlowViewManager : ViewGroupManager<FlowView>() {

    /** Props that make up one native setup; applied together after a props transaction */
    private data class Setup(val viewId: String, val flowJson: String, val types: Set<String>)

    /**
     * Per-host view model store: the flow view model lives exactly as long as this host and is cleared on drop.
     * Lifecycle and saved state still come from the Activity through the view tree
     */
    private class HostViewModelStoreOwner : ViewModelStoreOwner {
        override val viewModelStore = ViewModelStore()
    }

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
        /** Host this view opened; closed by identity so a newer host with the same view id survives */
        var host: CustomElementHost? = null
        var token: SetupToken? = null
        /** Removes the host width and mount listeners of the applied setup */
        var stopObserving: (() -> Unit)? = null
        var vmOwner: HostViewModelStoreOwner? = null
        // POC: RN children are custom element slots; they live inside the flow, not in FlowView.
        // Fabric sees this logical list until removeViewAt
        val children = mutableListOf<View>()
    }

    private val flowUiManager: FlowUiManager? by safeInject<FlowUiManager>()

    private val states = WeakHashMap<FlowView, ViewState>()

    private fun state(view: FlowView): ViewState = states.getOrPut(view) { ViewState() }

    override fun getName(): String = "AdaptyFlowView"

    override fun createViewInstance(reactContext: ThemedReactContext): FlowView {
        return FlowView(reactContext).apply {
            id = View.generateViewId()
        }
    }

    override fun onDropViewInstance(view: FlowView) {
        val state = states.remove(view)
        // Token and host closed first: late callbacks and re-attaches cannot register anything
        state?.token?.close()
        state?.stopObserving?.invoke()
        state?.host?.let(AdaptyCustomElementSlots::close)
        // Clears view model data and the platform view entry this view registered
        flowUiManager?.clearFlowView(view)
        view.setViewTreeViewModelStoreOwner(null)
        state?.vmOwner?.viewModelStore?.clear()
        super.onDropViewInstance(view)
    }

    @ReactProp(name = "viewId")
    fun setViewId(view: FlowView, id: String?) {
        state(view).viewId = id
    }

    @ReactProp(name = "flowJson")
    fun setFlowJson(view: FlowView, json: String?) {
        if (json.isNullOrEmpty()) return
        state(view).flowJson = json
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
        val setup = Setup(state.viewId ?: return, state.flowJson ?: return, state.types)
        if (setup != state.applied) setupView(view, state, setup)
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

    // Binds only to an attached instance with the same attach_seq; a late insert of an old slot stays unbound
    private fun mountSlot(parent: FlowView, child: View) {
        val viewId = states[parent]?.applied?.viewId ?: return
        val slotId = customElementSlotId(child) ?: return
        val instanceId = slotId.instanceId ?: return
        AdaptyCustomElementSlots.bind(child, viewId, instanceId, slotId.attachSeq)
    }

    // Idempotent: unbinds only if the instance still holds this exact child
    private fun unmountSlot(parent: FlowView, child: View) {
        val viewId = states[parent]?.applied?.viewId ?: return
        val instanceId = customElementSlotId(child)?.instanceId ?: return
        AdaptyCustomElementSlots.unbind(child, viewId, instanceId)
    }

    /** Host width from every layout of the flow view; slot samples after every Fabric mount batch */
    private fun observe(view: FlowView, reactContext: ThemedReactContext, host: CustomElementHost): () -> Unit {
        host.updateWidth(view.width)
        val widthListener = View.OnLayoutChangeListener { _, left, _, right, _, _, _, _, _ ->
            host.updateWidth(right - left)
        }
        view.addOnLayoutChangeListener(widthListener)
        val uiManager = UIManagerHelper.getUIManager(reactContext, UIManagerType.FABRIC)
        val mountListener = object : UIManagerListener {
            override fun willDispatchViewUpdates(uiManager: UIManager) = Unit
            override fun willMountItems(uiManager: UIManager) = Unit
            override fun didMountItems(uiManager: UIManager) = host.didMount()
            override fun didDispatchMountItems(uiManager: UIManager) = Unit
            override fun didScheduleMountItems(uiManager: UIManager) = Unit
        }
        uiManager?.addUIManagerEventListener(mountListener)
        return {
            view.removeOnLayoutChangeListener(widthListener)
            uiManager?.removeUIManagerEventListener(mountListener)
        }
    }

    private fun setupView(view: FlowView, state: ViewState, setup: Setup) {
        val reactContext = view.context as? ThemedReactContext ?: return
        val flowUiManager = flowUiManager ?: return

        state.token?.close()
        state.stopObserving?.invoke()
        state.stopObserving = null
        state.host?.let(AdaptyCustomElementSlots::close)
        state.host = null
        state.applied = setup
        val token = SetupToken().also { state.token = it }

        // Kept across re-setups: AdaptyFlowView caches its view model, so clearing here would cancel a live one
        val vmOwner = state.vmOwner ?: HostViewModelStoreOwner().also { state.vmOwner = it }
        // Set before setup so the SDK finds this owner instead of the Activity's
        view.setViewTreeViewModelStoreOwner(vmOwner)

        // Detach events can fire from onDetachedFromWindow while the React instance is going away
        val emit: RawEventEmitter = emit@{ eventId, eventData ->
            if (!reactContext.hasActiveReactInstance()) return@emit
            runCatching {
                reactContext.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                    .emit(eventId, eventData)
            }
        }
        val viewId = setup.viewId
        // An empty type set keeps the app's global resolver
        val resolver = setup.types.takeIf { it.isNotEmpty() }?.let { types ->
            val host = AdaptyCustomElementSlots.open(viewId, types, emit)
            state.host = host
            state.stopObserving = observe(view, reactContext, host)
            AdaptyRNCustomElementsResolver(host)
        }

        flowUiManager.setupFlowView(
            view,
            vmOwner,
            setup.flowJson,
            viewId,
            { eventViewId, eventId, eventData ->
                if (eventViewId != viewId) return@setupFlowView
                emit(eventId, eventData)
            },
            resolver,
            { token.isActive },
        )
    }
}

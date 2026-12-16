package com.adapty.react

import com.adapty.Adapty
import com.adapty.internal.crossplatform.CrossplatformHelper
import com.adapty.utils.FileLocation
import com.facebook.react.bridge.*
import com.facebook.react.modules.core.DeviceEventManagerModule

class AdaptyReactModule(reactContext: ReactApplicationContext) :
    AdaptyReactModuleSpec(reactContext) {
    companion object {
        const val NAME = "RNAdapty"
    }

    private var listenerCount = 0

    private val crossplatformHelper by lazy {
        CrossplatformHelper.shared
    }

    override fun initialize() {
        super.initialize()
        // Slot conformance trace latches: debug builds only (null in release)
        customElementsV1DebugHooks?.attach(reactApplicationContext)
        CrossplatformHelper.init(
            reactApplicationContext,
            { eventName, eventData ->
                // Slot conformance trace: a latched slot-set event never reaches JS
                val dropped = customElementsV1DebugHooks?.dropsEvent(eventName, eventData) == true
                if (listenerCount > 0 && !dropped) {
                    val receiver = reactApplicationContext.getJSModule(
                        DeviceEventManagerModule.RCTDeviceEventEmitter::class.java
                    )

                    receiver.emit(
                        eventName,
                        eventData,
                    )
                }
            },
            { value -> FileLocation.extract(value) },
            // isPresentationEmbedded: present flows and onboardings as dialog fragments in the host
            // activity, so a singleTask MainActivity reopened from the launcher does not clear them
            true,
        )
        crossplatformHelper.setActivity { reactApplicationContext.currentActivity }

    }

    override fun getName(): String = NAME

    // Read synchronously by JS before the first custom element host mounts (D8)
    override fun getTypedExportedConstants(): Map<String, Any?> =
        hashMapOf("customElementsProtocol" to AdaptyCustomElementsV1.protocol)

    override fun invalidate() {
        // Custom element subscriptions and sessions belong to this JS runtime
        AdaptyCustomElementsV1.closeRuntime()
        super.invalidate()
    }

    @ReactMethod
    override fun addListener(eventName: String) {
        listenerCount += 1
    }

    @ReactMethod
    override fun removeListeners(count: Double) {
        listenerCount -= 1

        if (listenerCount == 0) {
            Adapty.setOnProfileUpdatedListener(null)
        }
    }

    @ReactMethod
    override fun handle(method: String, args: ReadableMap, promise: Promise) {
        // Slot conformance trace latches (debug builds only); raw JSON, not a crossplatform response
        if (customElementsV1DebugHooks?.handle(method, args.getString("args").orEmpty(), promise) == true) return
        crossplatformHelper.onMethodCall(args.getString("args").orEmpty(), method) { data ->
            promise.resolve(data)
        }
    }

    private fun FileLocation.Companion.extract(value: String): FileLocation =
        if (value.lastOrNull() == 'r')
            fromResId(
                reactApplicationContext,
                reactApplicationContext.resources.getIdentifier(
                    value.dropLast(1),
                    "raw",
                    reactApplicationContext.packageName,
                )
            )
        else
            fromAsset(value.dropLast(1))
}

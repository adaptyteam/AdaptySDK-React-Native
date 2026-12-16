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
        if (BuildConfig.DEBUG) CustomElementsV1Debug.attach(reactApplicationContext)
        CrossplatformHelper.init(
            reactApplicationContext,
            { eventName, eventData ->
                // Slot conformance trace: a latched slot-set event never reaches JS
                val dropped = BuildConfig.DEBUG && CustomElementsV1Debug.dropsEvent(eventName, eventData)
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
        // Legacy POC: these custom element methods answer with raw JSON, not a crossplatform
        // response. The v1 methods go through the plugin like any other request
        when (method) {
            "flow_view_sync" -> {
                flowViewSync(args.getString("args").orEmpty(), promise)
                return
            }
            "custom_element_send_message" -> {
                customElementSendMessage(args.getString("args").orEmpty(), promise)
                return
            }
        }
        // Slot conformance trace latches (debug builds); raw JSON, as the POC methods above
        if (BuildConfig.DEBUG && method == CustomElementsV1Debug.METHOD) {
            CustomElementsV1Debug.handle(args.getString("args").orEmpty(), promise)
            return
        }
        crossplatformHelper.onMethodCall(args.getString("args").orEmpty(), method) { data ->
            promise.resolve(data)
        }
    }

    // POC: args are {"view_id"}; returns {"records": [...], "cursor": n} taken together on the UI thread,
    // {"error": "..."} for invalid args or a failure
    private fun flowViewSync(args: String, promise: Promise) {
        UiThreadUtil.runOnUiThread {
            val payload = runCatching {
                val viewId = org.json.JSONObject(args).get("view_id") as? String
                    ?: error("view_id is not a string")
                AdaptyCustomElementSlots.sync(viewId)
            }.getOrElse { failure ->
                org.json.JSONObject().put("error", failure.message ?: failure.toString()).toString()
            }
            promise.resolve(payload)
        }
    }

    // POC: args are {"view_id", "instance_id", "attach_seq", "message": {...}};
    // a send before the slot bind answers once the bind or its timeout settles it
    private fun customElementSendMessage(args: String, promise: Promise) {
        UiThreadUtil.runOnUiThread {
            val json = runCatching { org.json.JSONObject(args) }.getOrNull()
            val viewId = json?.opt("view_id") as? String
            val instanceId = json?.opt("instance_id") as? String
            val attachSeq = (json?.opt("attach_seq") as? Number)?.toInt()
            val message = runCatching {
                (json?.opt("message") as? org.json.JSONObject)?.let(AdaptyCustomElementSlots::jsonToMap)
            }.getOrNull()
            if (viewId == null || instanceId == null || attachSeq == null || message == null) {
                promise.resolve("{\"success\":false}")
            } else {
                AdaptyCustomElementSlots.sendMessage(viewId, instanceId, attachSeq, message) { sent ->
                    promise.resolve(if (sent) "{\"success\":true}" else "{\"success\":false}")
                }
            }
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

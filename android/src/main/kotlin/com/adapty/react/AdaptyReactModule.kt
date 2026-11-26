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
        CrossplatformHelper.init(
            reactApplicationContext,
            { eventName, eventData ->
                if (listenerCount > 0) {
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
        // POC: custom element methods answer with raw JSON, not a crossplatform response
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

    // POC: args are {"view_id", "instance_id", "attach_seq", "message": {...}}
    private fun customElementSendMessage(args: String, promise: Promise) {
        UiThreadUtil.runOnUiThread {
            val sent = runCatching {
                val json = org.json.JSONObject(args)
                val viewId = json.get("view_id") as? String ?: return@runCatching false
                val instanceId = json.get("instance_id") as? String ?: return@runCatching false
                val attachSeq = (json.get("attach_seq") as? Number)?.toInt() ?: return@runCatching false
                val message = json.get("message") as? org.json.JSONObject ?: return@runCatching false
                AdaptyCustomElementSlots.sendMessage(
                    viewId,
                    instanceId,
                    attachSeq,
                    AdaptyCustomElementSlots.jsonToMap(message),
                )
            }.getOrDefault(false)
            promise.resolve(if (sent) "{\"success\":true}" else "{\"success\":false}")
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

package com.adapty.react

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.Choreographer
import android.view.View
import android.view.ViewGroup
import androidx.compose.runtime.Composable
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.layout.IntrinsicMeasurable
import androidx.compose.ui.layout.IntrinsicMeasureScope
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.Measurable
import androidx.compose.ui.layout.MeasurePolicy
import androidx.compose.ui.layout.MeasureResult
import androidx.compose.ui.layout.MeasureScope
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.viewinterop.AndroidView
import com.adapty.ui.AdaptyCustomElementContent
import com.adapty.ui.AdaptyCustomElementContext
import com.adapty.ui.AdaptyCustomElementsResolver
import com.adapty.ui.AdaptyUiAsset
import com.facebook.react.R
import org.json.JSONArray
import org.json.JSONObject

// POC: custom elements of an embedded flow rendered by React Native.
//
// Every container the resolver's Compose adapter creates owns one instance record. Attached instances are
// announced to JS with `flow_view_custom_element_state`; JS renders one
// <View nativeID="adapty-custom-element:<instance_id>:<attach_seq>:<revision>"> per attached instance as a child of
// the AdaptyFlowView host, and AdaptyFlowViewManager hands it to `AdaptyCustomElementSlots` instead of FlowView.
// The fourth segment is the revision of the record the slot renders (applied-offer marker).
// All state lives on the main thread.

internal const val CUSTOM_ELEMENT_STATE_EVENT = "flow_view_custom_element_state"
private const val SLOT_PREFIX = "adapty-custom-element:"
/** Published revisions whose offers are kept to resolve a slot marker */
private const val OFFER_HISTORY_LIMIT = 16
/** Element messages held per instance until the slot bind */
private const val pendingSendLimit = 16
/** ms */
private const val pendingSendTimeout = 2_000L
private val mainHandler = Handler(Looper.getMainLooper())
private const val TELEMETRY_TAG = "AdaptyCustomElements"

/** Debug-level telemetry: debug builds, or `adb shell setprop log.tag.AdaptyCustomElements DEBUG` */
private inline fun telemetry(event: String, fields: () -> JSONObject) {
    if (BuildConfig.DEBUG || Log.isLoggable(TELEMETRY_TAG, Log.DEBUG)) Log.d(TELEMETRY_TAG, "$event ${fields()}")
}

/** Empty replay at the current global cursor */
internal fun emptySync(): String =
    JSONObject().put("records", JSONArray()).put("cursor", AdaptyCustomElementSlots.cursor).toString()

internal typealias RawEventEmitter = (name: String, body: String) -> Unit

/** `instanceId` null for a malformed slot id; `revision` is the marker of a four-segment id */
internal class CustomElementSlotId(val instanceId: String?, val attachSeq: Int, val revision: Long? = null)

/** nativeID "adapty-custom-element:<instance_id>:<attach_seq>[:<revision>]"; null for any other child */
internal fun customElementSlotId(view: View): CustomElementSlotId? {
    val nativeId = view.getTag(R.id.view_tag_native_id) as? String ?: return null
    if (!nativeId.startsWith(SLOT_PREFIX)) return null
    val parts = nativeId.removePrefix(SLOT_PREFIX).split(':')
    val attachSeq = parts.getOrNull(1)?.toIntOrNull()?.takeIf { it > 0 }
    if (parts.size !in 2..3 || parts[0].isEmpty() || attachSeq == null) return CustomElementSlotId(null, -1)
    return CustomElementSlotId(parts[0], attachSeq, parts.getOrNull(2)?.toLongOrNull())
}

/** Custom element state of one native flow view (one JS configuration id). */
internal class CustomElementHost(
    val viewId: String,
    val types: Set<String>,
    private val emitRaw: RawEventEmitter,
) {
    var isClosed = false
        private set
    /** Flow view width in px; 0 = unknown */
    var width = 0
        private set
    /** Attached instances only */
    private val attached = LinkedHashMap<String, CustomElementInstance>()

    /** Seeded at setup and reported on every layout of the flow view */
    fun updateWidth(width: Int) {
        if (this.width == width) return
        this.width = width
        attached.values.toList().forEach { it.hostWidthChanged() }
    }

    /** A Fabric mount batch has completed */
    fun didMount() {
        attached.values.toList().forEach { it.sampleMountedSlot(SampleSource.MOUNT) }
    }

    fun register(instance: CustomElementInstance) {
        if (isClosed) return
        attached[instance.instanceId] = instance
    }

    fun unregister(instance: CustomElementInstance) {
        if (attached[instance.instanceId] === instance) attached.remove(instance.instanceId)
    }

    fun attachedInstance(instanceId: String): CustomElementInstance? =
        if (isClosed) null else attached[instanceId]

    fun emit(body: String) {
        if (!isClosed) emitRaw(CUSTOM_ELEMENT_STATE_EVENT, body)
    }

    /** Records and cursor taken together; pending changes are emitted first so no record is older than its revision */
    fun syncPayload(): String {
        if (isClosed) return emptySync()
        attached.values.toList().forEach { it.flush(Publication.SYNC) }
        val records = JSONArray()
        attached.values.sortedBy { it.revision }.forEach { records.put(it.record()) }
        return JSONObject().put("records", records).put("cursor", AdaptyCustomElementSlots.cursor).toString()
    }

    /**
     * Held instances emit `attached: false` first, then the host closes so late callbacks and re-attaches
     * cannot register anything. Held sends are settled only once the host is closed
     */
    fun close() {
        if (isClosed) return
        val instances = attached.values.sortedBy { it.revision }
        instances.forEach { it.endAttachment() }
        isClosed = true
        attached.clear()
        instances.forEach { it.hostDidClose() }
        instances.forEach { it.failPendingSends() }
    }
}

internal enum class OfferState(val wire: String) {
    /** No selection since this attach */
    UNKNOWN("unknown"),
    /** Every selection since this attach offered zero width */
    BOOTSTRAP("bootstrap"),
    /** A positive finite or an unbounded offer was selected */
    SELECTED("selected"),
}

internal enum class Publication(val wire: String) {
    ATTACH("attach"), DETACH("detach"), DEFERRED("deferred"), SYNC("sync"),
}

internal enum class SampleSource(val wire: String) {
    /** `didMountItems` of a Fabric mount batch */
    MOUNT("mount"),
    /** Next frame after a bind that got no mount completion */
    FALLBACK("fallback"),
}

/** Instance record of one container, created with it by the Compose adapter. */
internal class CustomElementInstance(
    val host: CustomElementHost,
    val customId: String,
    val customType: String,
    private val container: CustomElementContainer,
) {
    private data class PublishedOffer(val revision: Long, val raw: Int?, val limit: Int?)

    /** One definitive selection, px; width null = unbounded */
    private class Selection(val width: Int?, val height: Int?)

    val instanceId: String = AdaptyCustomElementSlots.makeInstanceId()

    private var context: AdaptyCustomElementContext? = null
    private var snapshot: JSONObject? = null
    private var snapshotJson: String? = null
    private var direction = "ltr"

    private var offerState = OfferState.UNKNOWN
    /** Latest raw offer in px; null = unbounded or none */
    private var rawOffer: Int? = null
    private var proposedHeight: Int? = null
    /** Latest selection of an unknown attach made while the host width is unknown or zero */
    private var pendingSelection: Selection? = null

    private var publishedState = OfferState.UNKNOWN
    /** Published limit in px; null = unbounded or none */
    private var publishedLimit: Int? = null
    private var publishedHeight: Int? = null
    private var publishedRecord = JSONObject()
    private val offerHistory = ArrayDeque<PublishedOffer>()
    private val publications = mutableMapOf<String, Int>()
    /** Offers of the last `self` selections, for the feedback detector */
    private val selfSelections = ArrayDeque<String>()

    var attached = false
        private set
    var attachSeq = 0
        private set
    var revision = 0L
        private set

    /** Snapshot or direction changed since the last publication */
    private var contentDirty = false
    private var dirty = false
    private var emitScheduled = false

    /** A send issued before the slot bind; removed once, then settled once. Runs as its own timeout */
    private inner class PendingSend(
        val message: Map<String, Any?>,
        val attachSeq: Int,
        val completion: (Boolean) -> Unit,
        /** Monotonic, `SystemClock.uptimeMillis()` */
        val deadline: Long,
    ) : Runnable {
        /** A no-op once the entry was removed */
        override fun run() {
            if (pendingSends.remove(this)) completion(false)
        }
    }

    private val pendingSends = ArrayDeque<PendingSend>()
    /** Set while held sends are dispatched, so a re-entrant send queues behind them */
    private var draining = false

    private val density get() = container.resources.displayMetrics.density

    fun setContext(context: AdaptyCustomElementContext) {
        if (!host.isClosed) this.context = context
    }

    /** Runs inside the adapter's `update` block: values read here rerun it when they change */
    fun update(context: AdaptyCustomElementContext) {
        if (host.isClosed) return
        this.context = context
        val snapshot = snapshot(context)
        val json = snapshot.toString()
        if (json == snapshotJson) return
        this.snapshot = snapshot
        snapshotJson = json
        contentDirty = true
        scheduleEmit()
    }

    // region Offer

    /** Rule 1: `min(raw offer, host width)` in px; valid only while the host width is known */
    private val limit: Int? get() = rawOffer?.let { minOf(it, host.width) }

    /** Selects the offer from `MeasurePolicy.measure` of the adapter; px, null = unbounded */
    fun select(width: Int?, height: Int?, source: SelectionSource) {
        if (!attached) return
        val selection = Selection(width, height)
        // A fresh attach stays unknown until the host width is positive; the latest selection waits for it
        if (offerState == OfferState.UNKNOWN && host.width <= 0) {
            pendingSelection = selection
            telemetry("offer_pending") {
                traceFields().put("pending", width ?: JSONObject.NULL).put("source", source.wire)
            }
            scheduleEmit()
            return
        }
        pendingSelection = null
        if (applySelection(selection, source)) scheduleEmit()
    }

    /** Applies a selection to the offer state; true when state or raw offer changed */
    private fun applySelection(selection: Selection, source: SelectionSource?): Boolean {
        val width = selection.width
        val previousState = offerState
        val previousRaw = rawOffer
        // Zero offer: below one physical pixel; a mounted slot keeps its bound through a collapse
        if (width == 0) {
            if (offerState != OfferState.UNKNOWN) return false
            offerState = OfferState.BOOTSTRAP
            rawOffer = null
        } else {
            offerState = OfferState.SELECTED
            rawOffer = width
        }
        if (source != null) detectFeedback(width, source)
        proposedHeight = selection.height
        if (previousState == offerState && previousRaw == rawOffer) return false
        telemetry("offer") {
            traceFields().put("previous_state", previousState.wire).put("source", source?.wire ?: "pending")
        }
        return true
    }

    /** The flow's `LocalLayoutDirection`: seeded before attach, then observed by the adapter independently of measure */
    fun updateDirection(value: LayoutDirection) {
        val next = if (value == LayoutDirection.Rtl) "rtl" else "ltr"
        if (direction == next || host.isClosed) return
        direction = next
        contentDirty = true
        scheduleEmit()
    }

    /** Reports when the last six `self` selections alternate between the same two offers */
    private fun detectFeedback(width: Int?, source: SelectionSource) {
        if (source != SelectionSource.OWN) {
            selfSelections.clear()
            return
        }
        selfSelections.addLast(width?.toString() ?: "nil")
        if (selfSelections.size > 6) selfSelections.removeFirst()
        if (selfSelections.size == 6 && selfSelections[0] != selfSelections[1] &&
            (2 until 6).all { selfSelections[it] == selfSelections[it % 2] }
        ) {
            telemetry("feedback_loop") { traceFields().put("sequence", JSONArray(selfSelections.toList())) }
        }
    }

    fun hostWidthChanged() {
        container.adapter.note(InvalidationReason.HOST_WIDTH)
        scheduleEmit()
    }

    private fun resetOffer() {
        offerState = OfferState.UNKNOWN
        pendingSelection = null
        rawOffer = null
        proposedHeight = null
        offerHistory.clear()
        selfSelections.clear()
    }

    // endregion

    // region Attach / detach

    fun attach() {
        if (attached || host.isClosed) return
        resetOffer()
        attached = true
        attachSeq += 1
        host.register(this)
        emit(Publication.ATTACH)
        // A measure follows also when Compose would reuse its cached measurement
        container.adapter.invalidate(InvalidationReason.ATTACH)
        // Sends of an earlier attach, settled after the transition
        failPendingSends()
    }

    fun detach() {
        endAttachment()
        // Settled after the transition: a completion may start a new attach
        failPendingSends()
    }

    /**
     * Inactive → slot unbound → out of the registry → `attached: false` emitted. Held sends stay queued;
     * the caller settles them once its transition is complete
     */
    fun endAttachment() {
        if (!attached) return
        attached = false
        container.slot = null
        resetOffer()
        host.unregister(this)
        emit(Publication.DETACH)
    }

    /** The host settles held sends after this */
    fun hostDidClose() {
        attached = false
        container.slot = null
        context = null
    }

    // endregion

    // region Slot

    fun bind(slot: View, attachSeq: Int): Boolean {
        if (!attached || host.isClosed || attachSeq != this.attachSeq) return false
        container.slot = slot
        flushPendingSends()
        return true
    }

    /** Unbinds only this exact child */
    fun unbind(slot: View) {
        if (container.slot === slot) container.slot = null
    }

    fun sampleMountedSlot(source: SampleSource) = container.sample(source)

    /** Fourth segment of the slot `nativeID` when it names this binding */
    fun marker(slot: View): Long? {
        val id = customElementSlotId(slot) ?: return null
        return id.revision?.takeIf { id.instanceId == instanceId && id.attachSeq == attachSeq }
    }

    /** A marker outside the window or absent is unconfirmed: geometry only */
    fun isConfirmed(marker: Long?): Boolean = marker != null && offerHistory.any { it.revision == marker }

    // endregion

    // region Messages

    /** Main thread; [completion] runs exactly once. A send before the slot bind waits for it up to the timeout */
    fun sendMessage(attachSeq: Int, message: Map<String, Any?>, completion: (Boolean) -> Unit) {
        val context = context
        if (!attached || host.isClosed || attachSeq != this.attachSeq || context == null) {
            completion(false)
            return
        }
        if (container.slot != null && pendingSends.isEmpty() && !draining) {
            completion(dispatch(context, message))
            return
        }
        // Overflow resolves alone and at once, also before the bind
        if (pendingSends.size >= pendingSendLimit) {
            completion(false)
            return
        }
        val entry = PendingSend(message, attachSeq, completion, SystemClock.uptimeMillis() + pendingSendTimeout)
        pendingSends.addLast(entry)
        // Covers an attached instance whose slot is never bound
        mainHandler.postDelayed(entry, pendingSendTimeout)
    }

    /** Dispatches held sends in request order after a bind; each entry is re-checked right before dispatch */
    private fun flushPendingSends() {
        val boundSlot = container.slot
        if (draining || boundSlot == null) return
        val drainedAttachSeq = attachSeq
        draining = true
        // A completion that changes the attachment stops the drain; that transition settled the earlier sends
        while (pendingSends.isNotEmpty() && attached && attachSeq == drainedAttachSeq) {
            val entry = pendingSends.removeFirst()
            mainHandler.removeCallbacks(entry)
            val context = context
            // An expired entry is never dispatched, even when its timer has not fired yet
            val sent = if (SystemClock.uptimeMillis() < entry.deadline && attached && !host.isClosed &&
                entry.attachSeq == attachSeq && container.slot === boundSlot && context != null
            ) dispatch(context, entry.message) else false
            entry.completion(sent)
        }
        draining = false
        // Sends of a newer attach whose bind came during the drain
        if (container.slot != null && pendingSends.isNotEmpty()) flushPendingSends()
    }

    /** Detach, a new attach or host close, after the transition: every held send resolves false */
    fun failPendingSends() {
        if (pendingSends.isEmpty()) return
        val entries = pendingSends.toList()
        pendingSends.clear()
        entries.forEach {
            mainHandler.removeCallbacks(it)
            it.completion(false)
        }
    }

    /** False when the SDK context throws */
    private fun dispatch(context: AdaptyCustomElementContext, message: Map<String, Any?>): Boolean =
        runCatching { context.send(message) }.isSuccess

    // endregion

    // region State

    /** The last published record */
    fun record(): JSONObject = publishedRecord

    /** Publishes pending changes of an attached instance when they differ from the published record */
    fun flush(publication: Publication) {
        if (!dirty || !attached || host.width <= 0) return
        // The host became positive: the latest selection held for a fresh attach is applied once
        pendingSelection?.let {
            pendingSelection = null
            applySelection(it, null)
        }
        dirty = false
        val readinessChanged = (offerState == OfferState.UNKNOWN) != (publishedState == OfferState.UNKNOWN)
        // Limits compare in physical pixels
        if (!contentDirty && !readinessChanged && limit == publishedLimit) return
        emit(publication)
    }

    /** Detached instances keep changes locally; attach sends the full record */
    private fun scheduleEmit() {
        dirty = true
        if (!attached || emitScheduled) return
        emitScheduled = true
        // At most one deferred publication per display frame; the latest state wins
        Choreographer.getInstance().postFrameCallback {
            emitScheduled = false
            flush(Publication.DEFERRED)
        }
    }

    /** Revision and record are built in one main-thread step */
    private fun emit(publication: Publication) {
        dirty = false
        if (host.isClosed) return
        revision = AdaptyCustomElementSlots.nextRevision()
        publishedState = offerState
        publishedLimit = if (offerState == OfferState.UNKNOWN) null else limit
        publishedHeight = proposedHeight
        contentDirty = false
        if (offerState != OfferState.UNKNOWN) {
            offerHistory.addLast(PublishedOffer(revision, rawOffer, publishedLimit))
            if (offerHistory.size > OFFER_HISTORY_LIMIT) offerHistory.removeFirst()
        }
        publishedRecord = buildRecord()
        publications[publication.wire] = (publications[publication.wire] ?: 0) + 1
        telemetry("publish") {
            traceFields().put("kind", publication.wire).put("counters", JSONObject(publications.toMap()))
        }
        host.emit(publishedRecord.toString())
    }

    private fun dp(px: Int?): Any = px?.let { it.toDouble() / density } ?: JSONObject.NULL

    private fun buildRecord(): JSONObject = JSONObject()
        .put("view_id", host.viewId)
        .put("instance_id", instanceId)
        .put("custom_id", customId)
        .put("custom_type", customType)
        .put("revision", revision)
        .put("attached", attached)
        .put("attach_seq", attachSeq)
        .put("direction", direction)
        .apply {
            snapshot?.let { put("snapshot", it) }
            if (publishedState != OfferState.UNKNOWN) {
                put(
                    "constraints",
                    JSONObject().put("max_width", dp(publishedLimit)).put("proposed_height", dp(publishedHeight)),
                )
            }
        }

    fun traceFields(): JSONObject = JSONObject()
        .put("view_id", host.viewId).put("custom_id", customId).put("instance_id", instanceId)
        .put("attach_seq", attachSeq).put("bind_seq", container.bindSeq).put("revision", revision)
        .put("state", offerState.wire).put("raw", dp(rawOffer)).put("raw_px", rawOffer ?: JSONObject.NULL)
        .put("published_limit", dp(publishedLimit)).put("host_width", dp(host.width)).put("host_px", host.width)

    // endregion

    private companion object {
        fun snapshot(context: AdaptyCustomElementContext): JSONObject {
            val strings = JSONObject()
            context.stringKeys.forEach { key -> strings.put(key, context.text(key)?.toString() ?: JSONObject.NULL) }
            val bindings = JSONObject()
            context.bindingKeys.forEach { key -> bindings.put(key, json(context.bindingJsonValue(key))) }
            val assets = JSONObject()
            context.assetKeys.forEach { key -> assets.put(key, describe(context.asset(key))) }
            return JSONObject()
                .put("payload", context.payloadString ?: JSONObject.NULL)
                .put("strings", strings)
                .put("bindings", bindings)
                .put("assets", assets)
        }

        fun json(value: Any?): Any = when (value) {
            null -> JSONObject.NULL
            is Map<*, *> -> JSONObject().apply { value.forEach { (k, v) -> put(k.toString(), json(v)) } }
            is List<*> -> JSONArray().apply { value.forEach { put(json(it)) } }
            is Boolean, is Number, is String -> value
            else -> value.toString()
        }

        fun describe(asset: AdaptyUiAsset?): Any = when (asset) {
            null -> JSONObject.NULL
            is AdaptyUiAsset.Color -> {
                val argb = asset.value
                val rgba = (argb shl 8) or (argb ushr 24)
                JSONObject().put("type", "color").put("value", "#%08X".format(rgba))
            }
            is AdaptyUiAsset.Image.Remote -> JSONObject().put("type", "image").put("url", asset.url)
            is AdaptyUiAsset.Image.Local -> when (val source = asset.source) {
                is AdaptyUiAsset.Image.Source.Uri ->
                    JSONObject().put("type", "image").put("url", source.uri.toString())
                is AdaptyUiAsset.Image.Source.AndroidAsset ->
                    JSONObject().put("type", "image").put("url", "file:///android_asset/${source.path}")
                else -> JSONObject().put("type", "unsupported")
            }
            else -> JSONObject().put("type", "unsupported")
        }
    }
}

/**
 * Hosts a React Native slot inside the flow. RN lays the slot out; the container answers measures from the slot
 * frame sampled after a Fabric mount batch and never selects an offer.
 */
internal class CustomElementContainer(
    context: Context,
    host: CustomElementHost,
    customId: String,
    customType: String,
    val adapter: CustomElementAdapter,
) : ViewGroup(context) {
    private data class SlotSample(val marker: Long?, val width: Int, val height: Int)

    val instance = CustomElementInstance(host, customId, customType, this)

    /** Advanced on every bind and unbind so callbacks of an earlier binding are dropped */
    var bindSeq = 0
        private set
    /** Slot frame of the current binding, px */
    private var frameWidth = 0
    private var frameHeight = 0
    private var lastSample: SlotSample? = null
    /** Bind sequence of the last sample, so the next-frame fallback skips a bind already sampled */
    private var sampledBind = -1

    init {
        layoutParams = LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT)
        clipChildren = true
    }

    var slot: View? = null
        set(value) {
            if (field === value) return
            val old = field
            field = null
            lastSample = null
            if (old != null) {
                bindSeq += 1
                frameWidth = 0
                frameHeight = 0
                adapter.note(InvalidationReason.UNBIND)
                if (old.parent === this) removeView(old)
                telemetry("unbind") { instance.traceFields() }
            }
            value ?: return
            when (val parent = value.parent) {
                is CustomElementContainer -> parent.slot = null
                is ViewGroup -> parent.removeView(value)
            }
            field = value
            addView(value)
            bindSeq += 1
            telemetry("bind") { instance.traceFields() }
            scheduleFirstSample(value, bindSeq)
        }

    /** A bind is followed by a sample even when no mount completion arrives for it (pending attach queue drain) */
    private fun scheduleFirstSample(bound: View, sequence: Int) {
        Choreographer.getInstance().postFrameCallback {
            if (slot !== bound || bindSeq != sequence || !instance.attached || instance.host.isClosed) return@postFrameCallback
            if (sampledBind == sequence) return@postFrameCallback
            instance.sampleMountedSlot(SampleSource.FALLBACK)
        }
    }

    /** The only source of stored geometry; runs after a mount batch, never inside one */
    fun sample(source: SampleSource) {
        val slot = slot ?: return
        sampledBind = bindSeq
        val width = slot.width
        val height = slot.height
        // Origin first, before the comparison: the same offset arriving twice is corrected twice
        if (slot.left != 0 || slot.top != 0) {
            telemetry("slot_origin") {
                instance.traceFields().put("source", source.wire).put("x", slot.left).put("y", slot.top)
            }
            slot.layout(0, 0, width, height)
        }
        val marker = instance.marker(slot)
        val sample = SlotSample(marker, width, height)
        if (sample == lastSample) return
        lastSample = sample
        val sizeChanged = frameWidth != width || frameHeight != height
        frameWidth = width
        frameHeight = height
        telemetry("slot_frame") {
            instance.traceFields().put("source", source.wire).put("marker", marker ?: JSONObject.NULL)
                .put("confirmed", instance.isConfirmed(marker)).put("w", width).put("h", height)
                .put("changed", sizeChanged)
        }
        // A marker-only sample is stored and requests no layout
        if (sizeChanged) {
            adapter.note(InvalidationReason.SLOT_FRAME)
            requestLayout()
        }
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        instance.attach()
    }

    override fun onDetachedFromWindow() {
        instance.detach()
        super.onDetachedFromWindow()
    }

    /** Reads the model only: width from the frame, limited by a finite spec; height clamped by `AT_MOST` */
    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        val widthSize = MeasureSpec.getSize(widthMeasureSpec)
        val width = when (MeasureSpec.getMode(widthMeasureSpec)) {
            MeasureSpec.EXACTLY -> widthSize
            MeasureSpec.AT_MOST -> minOf(frameWidth, widthSize)
            else -> frameWidth
        }
        val slotHeight = maxOf(frameHeight, 1)
        val heightSize = MeasureSpec.getSize(heightMeasureSpec)
        val height = when (MeasureSpec.getMode(heightMeasureSpec)) {
            MeasureSpec.EXACTLY -> heightSize
            MeasureSpec.AT_MOST -> minOf(slotHeight, heightSize)
            else -> slotHeight
        }
        setMeasuredDimension(width, height)
    }

    /** RN positions the slot; samples correct its origin */
    override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) = Unit
}

internal enum class InvalidationReason { ATTACH, UNBIND, HOST_WIDTH, SLOT_FRAME }

internal enum class SelectionSource(val wire: String) {
    /** The pass was requested by the element's own frame change only */
    OWN("self"),
    EXTERNAL("external"),
    MIXED("mixed"),
}

/** One per retained composition: shared by the measure policy, the container and its instance */
internal class CustomElementAdapter {
    var container: CustomElementContainer? = null
    /** Read by `measure`; bumped on attach */
    val generation = mutableIntStateOf(0)
    private val reasons = mutableSetOf<InvalidationReason>()

    fun invalidate(reason: InvalidationReason) {
        reasons.add(reason)
        generation.intValue++
    }

    /** Cause of a layout pass requested through the view tree */
    fun note(reason: InvalidationReason) {
        reasons.add(reason)
    }

    fun consumeSelectionSource(): SelectionSource {
        val source = when {
            InvalidationReason.SLOT_FRAME !in reasons -> SelectionSource.EXTERNAL
            reasons.size == 1 -> SelectionSource.OWN
            else -> SelectionSource.MIXED
        }
        reasons.clear()
        return source
    }
}

/** The only offer authority: one `measure` call is one pass and selects once; intrinsics select nothing */
private class CustomElementMeasurePolicy(private val adapter: CustomElementAdapter) : MeasurePolicy {
    override fun MeasureScope.measure(measurables: List<Measurable>, constraints: Constraints): MeasureResult {
        // Reading the state re-runs this measure after an attach
        adapter.generation.intValue
        val width = if (constraints.hasBoundedWidth) constraints.maxWidth else null
        val height = if (constraints.hasBoundedHeight) constraints.maxHeight else null
        adapter.container?.instance?.select(width, height, adapter.consumeSelectionSource())
        val child = measurables.single().measure(constraints)
        return layout(child.width, child.height) { child.place(0, 0) }
    }

    override fun IntrinsicMeasureScope.minIntrinsicWidth(measurables: List<IntrinsicMeasurable>, height: Int) =
        measurables.single().minIntrinsicWidth(height)

    override fun IntrinsicMeasureScope.maxIntrinsicWidth(measurables: List<IntrinsicMeasurable>, height: Int) =
        measurables.single().maxIntrinsicWidth(height)

    override fun IntrinsicMeasureScope.minIntrinsicHeight(measurables: List<IntrinsicMeasurable>, width: Int) =
        measurables.single().minIntrinsicHeight(width)

    override fun IntrinsicMeasureScope.maxIntrinsicHeight(measurables: List<IntrinsicMeasurable>, width: Int) =
        measurables.single().maxIntrinsicHeight(width)
}

@Composable
private fun CustomElementAdapterContent(
    host: CustomElementHost,
    customType: String,
    customId: String,
    context: AdaptyCustomElementContext,
) {
    val adapter = remember { CustomElementAdapter() }
    val policy = remember(adapter) { CustomElementMeasurePolicy(adapter) }
    // The flow provides its own direction; a change recomposes and re-runs `update` without a measure
    val direction = LocalLayoutDirection.current
    Layout(
        content = {
            AndroidView(
                factory = {
                    CustomElementContainer(it, host, customId, customType, adapter).also { container ->
                        container.instance.setContext(context)
                        // Before the container attaches, so the attach record carries the flow's direction
                        container.instance.updateDirection(direction)
                        adapter.container = container
                    }
                },
                update = {
                    it.instance.updateDirection(direction)
                    it.instance.update(context)
                },
            )
        },
        measurePolicy = policy,
    )
}

/** Hosts by view id, and the entry points of the view manager and the module. */
internal object AdaptyCustomElementSlots {
    private val hosts = mutableMapOf<String, CustomElementHost>()

    /**
     * Process-global, so a host recreated under the same view id continues the revisions and never reuses
     * an instance id; last revision handed out is the replay cursor
     */
    var cursor = 0L
        private set
    private var instanceCounter = 0L

    fun nextRevision(): Long = ++cursor

    fun makeInstanceId(): String = (++instanceCounter).toString()

    fun open(viewId: String, types: Set<String>, emit: RawEventEmitter): CustomElementHost {
        hosts[viewId]?.close()
        return CustomElementHost(viewId, types, emit).also { hosts[viewId] = it }
    }

    /** Removes the map entry only if it still holds this host */
    fun close(host: CustomElementHost) {
        host.close()
        if (hosts[host.viewId] === host) hosts.remove(host.viewId)
    }

    fun bind(slot: View, viewId: String, instanceId: String, attachSeq: Int): Boolean =
        hosts[viewId]?.attachedInstance(instanceId)?.bind(slot, attachSeq) ?: false

    fun unbind(slot: View, viewId: String, instanceId: String) {
        hosts[viewId]?.attachedInstance(instanceId)?.unbind(slot)
    }

    /** Unknown or closed view ids give an empty replay at the current cursor */
    fun sync(viewId: String): String = hosts[viewId]?.syncPayload() ?: emptySync()

    /** Main thread; [completion] runs exactly once */
    fun sendMessage(
        viewId: String,
        instanceId: String,
        attachSeq: Int,
        message: Map<String, Any?>,
        completion: (Boolean) -> Unit,
    ) {
        val instance = hosts[viewId]?.attachedInstance(instanceId) ?: return completion(false)
        instance.sendMessage(attachSeq, message, completion)
    }

    fun jsonToMap(json: JSONObject): Map<String, Any?> =
        json.keys().asSequence().associateWith { key -> jsonValue(json.opt(key)) }

    private fun jsonValue(value: Any?): Any? = when (value) {
        null, JSONObject.NULL -> null
        is JSONObject -> jsonToMap(value)
        is JSONArray -> (0 until value.length()).map { jsonValue(value.opt(it)) }
        else -> value
    }
}

/** Per-view resolver: hands the element to React Native when JS mapped its type; `resolve` only picks content. */
internal class AdaptyRNCustomElementsResolver(
    private val host: CustomElementHost,
) : AdaptyCustomElementsResolver {

    override fun resolve(type: String, id: String): AdaptyCustomElementContent? {
        if (type !in host.types) return null
        return AdaptyCustomElementContent.compose { context ->
            CustomElementAdapterContent(host, type, id, context)
        }
    }
}

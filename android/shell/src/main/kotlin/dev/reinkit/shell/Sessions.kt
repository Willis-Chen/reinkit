package dev.reinkit.shell

import android.os.SystemClock
import android.util.Log
import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import dev.reinkit.core.ActionLedger
import dev.reinkit.core.ActionRecord
import dev.reinkit.core.Arbiter
import dev.reinkit.core.Control
import dev.reinkit.core.ControlChannel
import dev.reinkit.core.Rejection
import dev.reinkit.core.Request
import dev.reinkit.core.Surface
import dev.reinkit.core.Viewpoint
import dev.reinkit.platform.obj
import dev.reinkit.platform.text
import dev.reinkit.shell.audio.AudioSource
import dev.reinkit.shell.input.ActionDispatcher
import dev.reinkit.shell.input.InputDriver
import dev.reinkit.shell.input.KeyboardFocus
import dev.reinkit.shell.media.MediaHub
import dev.reinkit.shell.ui.UiSource
import dev.reinkit.shell.video.VideoSource
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit

internal class Sessions(
    private val target: String,
    private val runtimeId: String,
    private val bridge: CompanionBridge,
) {
    private val gate = Any()
    private val leases = mutableMapOf<String, Lease>()
    private val control = Arbiter()
    private var handoff = CountDownLatch(0)
    private val writer = Executors.newSingleThreadExecutor()
    private val cleanup = Executors.newSingleThreadExecutor()
    private val jobs = idleWorkerPool(8, 64)
    private val clock = Executors.newSingleThreadScheduledExecutor()
    private val context = checkNotNull(bridge.context)
    private val displays = Displays(context)
    private val input = InputDriver(context)
    private val video = VideoSource(context)
    private val audio = AudioSource(bridge::peer)
    private val ui = UiSource(context, bridge::peer, { event -> broadcast("ui.changed", event, "ui.observe") }, ::rule)
    private val screenshots = Screenshots(ui::screenshot)
    private val actions = ActionDispatcher(input, ui, displays::matches)
    private val operations =
        Operations(context, bridge, input, ui, audio, {
            broadcast("app.changed", it, "app.manage")
        }, { broadcast("device.changed", it, if (it.text("operation").startsWith("ime.")) "ime.manage" else "device.read") }, { id, event ->
            synchronized(gate) {
                val lease = leases[id]
                if (lease != null && control.owner == id && "diagnostics" in lease.permissions) lease.emit("diagnostics.changed", event)
            }
        }) { sessionId, data ->
            synchronized(gate) { leases[sessionId]?.emit("transfer.changed", data) }
        }
    val media = MediaHub { params, surface -> if (surface == null) audio.open(params) else video.open(params, surface.version) }
    private val now get() = SystemClock.elapsedRealtime()

    init {
        bridge.onUiEvent = { json -> ui.appEvent(JsonParser.parseString(json).asJsonObject) }
        clock.scheduleWithFixedDelay({
            try {
                synchronized(gate) {
                    for (lease in leases.values) {
                        if ((lease.screenshot?.expires ?: Long.MAX_VALUE) <= now) lease.screenshot = null
                    }
                    leases.values.filter { it.expires <= now }.forEach { retire(it) }
                }
                for (surface in displays.refresh()) {
                    media.changed(surface.id)
                    broadcast("surface.changed", surface.json())
                    writer.execute { resetInput() }
                }
            } catch (e: Exception) {
                Log.w("ReinKitSessions", "Sweep failed: ${e.javaClass.simpleName}")
            }
        }, 250, 250, TimeUnit.MILLISECONDS)
    }

    private inner class Lease(
        val permissions: Set<String>,
    ) {
        val id = UUID.randomUUID().toString()
        var screenshot: Screenshot? = null
        val ledger = ActionLedger()
        var token = UUID.randomUUID().toString()
        var expires = now + LEASE_MS
        var connection: Connection? = null
        var types = setOf<String>()
        var seq = 0L
        val history = linkedMapOf<Long, String>()
        var historySize = 0

        fun requirePermission(permission: String) {
            if (permission !in permissions) throw Rejection("PERMISSION_DENIED")
        }

        fun emit(
            type: String,
            data: JsonObject,
        ) {
            if (type !in types) return
            val message = Control.event(runtimeId, id, ++seq, type, data)
            history[seq] = message
            historySize += message.length
            while (history.size > 128 || historySize > 1048576)historySize -= history.remove(history.keys.first())!!.length
            connection?.out?.invoke(message)
        }

        fun subscribe(
            p: JsonObject,
            description: JsonObject,
        ): JsonObject {
            val requested = p["types"].asJsonArray.map { it.asString }.toSet()
            val after = p["afterSeq"]?.asLong
            if (after != null) {
                if (requested != types || after > seq ||
                    (after < seq && !history.containsKey(after + 1))
                ) {
                    throw Rejection("RESYNC_REQUIRED")
                }
                history.filterKeys { it > after }.values.forEach { connection?.out?.invoke(it) }
            } else {
                history.clear()
                historySize = 0
            }
            types = requested
            return obj("snapshot" to description, "seq" to seq, "window" to 128)
        }

        fun picture(
            stream: String,
            seq: Long,
            surface: Surface,
        ) {
            synchronized(gate) {
                if ("observation.available" !in types || connection == null || !displays.matches(surface)) return
                val view = Viewpoint(surface, now)
                ledger.remember(view)
                emit(
                    "observation.available",
                    surface.json().apply {
                        addProperty("observationId", view.id)
                        add("frame", obj("streamId" to stream, "frameSeq" to seq))
                    },
                )
            }
        }
    }

    private fun broadcast(
        type: String,
        data: JsonObject,
        permission: String? = null,
    ) {
        synchronized(gate) {
            leases.values.filter { permission == null || permission in it.permissions }.forEach { it.emit(type, data) }
        }
    }

    private fun retire(lease: Lease) {
        detach(lease)
        leases.remove(lease.id)
        cleanup.execute { operations.files.close(lease.id) }
    }

    fun claimScreenshot(
        path: String,
        token: String,
    ): ByteArray? =
        synchronized(gate) {
            val lease =
                leases.values.firstOrNull {
                    it.expires > now && it.connection != null && it.screenshot?.accepts(path, token) == true
                } ?: return@synchronized null
            lease.screenshot?.bytes.also { lease.screenshot = null }
        }

    private fun detach(lease: Lease) {
        lease.screenshot = null
        lease.connection = null
        release(lease)
        media.expired(lease.id)
    }

    private fun resetInput() {
        try {
            input.release()
        } catch (e: Exception) {
            Log.w("ReinKitInput", "Release failed: ${e.javaClass.simpleName}")
        }
    }

    private fun release(lease: Lease) {
        lease.ledger.clearViews()
        if (control.owner == lease.id) {
            val epoch = control.epoch
            control.release(lease.id, epoch)
            val draining = CountDownLatch(1)
            handoff = draining
            writer.execute {
                try {
                    resetInput()
                    ui.clearRules()
                    operations.apps.stopMonitoring()
                    operations.diagnostics.stopMonitoring()
                } finally {
                    draining.countDown()
                }
            }
            lease.emit("control.revoked", obj("controlEpoch" to epoch))
        }
    }

    private fun rule(
        epoch: Long,
        method: String,
        params: JsonObject,
    ) {
        synchronized(gate) {
            val lease = leases[control.owner] ?: return
            if ("ui.observe" !in lease.permissions) return
            if (control.epoch != epoch) return
            writer.execute {
                if (synchronized(gate) { control.holds(lease.id, epoch) && lease.expires > now }) {
                    try {
                        ui.invoke(method, params)
                    } catch (e: Exception) {
                        Log.w("ReinKitRule", "Rule failed: ${e.javaClass.simpleName}")
                    }
                }
            }
        }
    }

    private fun describe(lease: Lease): JsonObject {
        val scopes = lease.permissions
        val capabilities = obj("android.companion" to bridge.describe())

        fun ready(name: String) {
            capabilities.add(name, obj("state" to "ready"))
        }
        for (scope in scopes) {
            if (!scope.startsWith("audio.") && scope != "display.snapshot") ready(scope)
        }
        if ("control" in scopes) {
            capabilities.add(
                "input.touch",
                obj(
                    "state" to "ready",
                    "version" to "1",
                    "actions" to
                        listOf(
                            "tap",
                            "swipe",
                            "input.tap",
                            "input.longPress",
                            "input.drag",
                            "input.gesture",
                            "input.scroll",
                            "ui.scroll",
                            "input.release",
                        ),
                    "constraints" to obj("maxContacts" to 10, "maxSteps" to 2048, "maxDurationMs" to 60000),
                ),
            )
            capabilities.add(
                "input.key",
                obj(
                    "state" to "ready",
                    "version" to "1",
                    "actions" to
                        listOf("input.key", "input.back", "input.home", "input.recents", "input.wake", "input.sleep") +
                        if ("ui.observe" in scopes) listOf("input.hideKeyboard") else emptyList(),
                ),
            )
        }
        if ("display.snapshot" in scopes) {
            val ready = ui.canScreenshot
            capabilities.add("display.snapshot", obj("state" to if (ready) "ready" else "unavailable"))
        }
        if ("display.stream" in scopes) capabilities.add("display.stream", video.capabilities())
        if (scopes.any { it.startsWith("audio.") }) {
            audio.capabilities().entrySet().forEach {
                if (it.key in scopes) {
                    capabilities.add(it.key, it.value)
                }
            }
        }
        if ("ui.observe" in scopes || "input.text" in scopes) {
            val status = ui.capabilities()
            status.entrySet().forEach {
                if ("ui.observe" in scopes || it.key == "input.ime") capabilities.add(it.key, it.value)
            }
            if ("input.text" in scopes) {
                if ("control" in scopes) {
                    capabilities.add(
                        "keyboard.press",
                        obj(
                            "state" to "ready",
                            "version" to "1",
                            "actions" to listOf("keyboard.press"),
                            "constraints" to mapOf("keys" to InputDriver.keyboardKeys.keys.toList()),
                        ),
                    )
                }
                val edits = mutableListOf("typeText", "input.keys")
                if ("ui.observe" in scopes) edits.add("ui.setText")
                if (status.getAsJsonObject("input.ime").text("state") == "ready") edits.add("ime.action")
                capabilities.add(
                    "input.text",
                    obj(
                        "state" to "ready",
                        "actions" to edits,
                        "constraints" to mapOf("editorObservation" to true, "directKeyboard" to true, "imeObservation" to true),
                    ),
                )
            }
        }
        return obj(
            "runtimeId" to runtimeId,
            "sessionId" to lease.id,
            "targetId" to target,
            "surfaces" to displays.list(),
            "capabilities" to capabilities,
            "controlEpoch" to synchronized(gate) { control.epoch.takeIf { control.owner == lease.id } },
        )
    }

    inner class Connection(
        val sendPart: (String) -> Unit,
        val out: (String) -> Unit,
    ) {
        private val channel = ControlChannel(target, runtimeId, MediaHub.formats.values.toList())
        private var bound: Lease? = null

        @Volatile private var closed = false

        // Completing session.close clears the pending map. Discard results from late workers.
        private fun reply(
            req: Request,
            body: () -> String,
        ) {
            synchronized(channel) {
                if (closed) return
                val text = body()
                if (req.method == "session.close") closed = true
                out(text)
            }
        }

        fun receive(text: String) {
            if (closed) return
            when (val incoming = channel.receive(text)) {
                is ControlChannel.Reply -> {
                    out(incoming.text)
                }

                is ControlChannel.Dispatch -> {
                    val req = incoming.request
                    val run =
                        Runnable {
                            try {
                                if (!closed) {
                                    val result = dispatch(req)
                                    reply(req) { channel.complete(req, result, sendPart) }
                                }
                            } catch (e: Exception) {
                                reply(req) { channel.reject(req, reason(e)) }
                            } catch (e: LinkageError) {
                                Log.w("ReinKit", "Unsupported API: ${e.javaClass.simpleName}")
                                reply(req) { channel.reject(req, "API_UNAVAILABLE") }
                            }
                        }
                    if (req.method in
                        setOf(
                            "control.acquire",
                            "wait",
                            "observe",
                            "android.invoke",
                            "media.open",
                            "media.configure",
                            "media.requestKeyframe",
                            "session.open",
                            "session.describe",
                            "session.resume",
                            "events.subscribe",
                        )
                    ) {
                        try {
                            jobs.execute(run)
                        } catch (
                            e: RejectedExecutionException,
                        ) {
                            reply(req) { channel.reject(req, "RUNTIME_BUSY") }
                        }
                    } else {
                        run.run()
                    }
                }
            }
        }

        fun close() {
            synchronized(gate) {
                closed = true
                bound?.let { if (it.connection === this) detach(it) }
                channel.close()
            }
        }

        private fun current(id: String): Lease {
            val lease = leases[id] ?: throw Rejection("SESSION_EXPIRED")
            if (lease.expires <= now) throw Rejection("SESSION_EXPIRED")
            if (closed || lease.connection !== this) throw Rejection("SESSION_REPLACED")
            return lease
        }

        private fun open(req: Request): JsonObject {
            val p = req.params
            val opening = req.method == "session.open"
            val lease =
                if (opening) {
                    val scopes = p["permissions"].asJsonArray.map { it.asString }.toSet()
                    if ("ui.observe" in scopes || "display.snapshot" in scopes) ui.connect()
                    Lease(scopes)
                } else {
                    synchronized(gate) {
                        val old = leases[p.text("sessionId")] ?: throw Rejection("SESSION_EXPIRED")
                        if (old.token != p.text("resumeToken")) throw Rejection("RESUME_DENIED")
                        old
                    }
                }
            val description = describe(lease)
            synchronized(gate) {
                if (closed) throw Rejection("SESSION_EXPIRED")
                if (opening) {
                    if (leases.size >= 32) throw Rejection("SESSION_BUSY")
                    for (required in p["required"].asJsonArray) {
                        if (description["capabilities"]
                                .asJsonObject
                                .getAsJsonObject(required.asString)
                                ?.get("state")
                                ?.asString !=
                            "ready"
                        ) {
                            throw Rejection("CAPABILITY_UNAVAILABLE")
                        }
                    }
                } else {
                    if (leases[lease.id] !== lease || lease.expires <= now) throw Rejection("SESSION_EXPIRED")
                    if (lease.token != p.text("resumeToken")) throw Rejection("RESUME_DENIED")
                    detach(lease)
                    description.remove("controlEpoch")
                    lease.token = UUID.randomUUID().toString()
                }
                lease.connection = this
                leases[lease.id] = lease
                lease.expires = now + LEASE_MS
                bound = lease
                description.addProperty("leaseMs", LEASE_MS)
                description.addProperty("resumeToken", lease.token)
                return description
            }
        }

        private fun dispatch(req: Request): JsonObject {
            val p = req.params
            if (req.method == "session.open" || req.method == "session.resume") return open(req)
            val id = p.text("sessionId")
            val lease = synchronized(gate) { current(id) }
            val ledger = lease.ledger
            val epoch = p["controlEpoch"]?.asLong
            when (req.method) {
                "control.acquire" -> {
                    lease.requirePermission("control")
                    val barrier = synchronized(gate) { handoff }
                    if (!barrier.await(2500, TimeUnit.MILLISECONDS)) throw Rejection("CONTROL_BUSY")
                    return synchronized(gate) {
                        current(id)
                        if (handoff !== barrier) throw Rejection("CONTROL_BUSY")
                        obj("controlEpoch" to control.acquire(id))
                    }
                }

                "session.describe" -> {
                    return describe(lease)
                }

                "events.subscribe" -> {
                    val description = describe(lease)
                    return synchronized(gate) { current(id).subscribe(p, description) }
                }

                "wait" -> {
                    return synchronized(
                        gate,
                    ) { current(id).ledger.lookup(p.text("actionId")) }.waitFor(p["timeoutMs"].asLong.coerceAtMost(30000))
                }

                "observe" -> {
                    val surface = displays.get(p.text("surfaceId"))
                    val include =
                        p
                            .getAsJsonArray(
                                "include",
                            )?.map { it.asString } ?: if ("ui.observe" in lease.permissions) listOf("nodes") else emptyList()
                    if ("image" in include) lease.requirePermission("display.snapshot")
                    if ("nodes" in include) lease.requirePermission("ui.observe")
                    if ("ime" in include) {
                        lease.requirePermission("input.text")
                        if (surface.id != "main") throw Rejection("UNSUPPORTED_DISPLAY")
                        if ("nodes" !in include) throw Rejection("INVALID_ARGUMENT")
                    }
                    val before = now
                    val editorId =
                        if ("editor" in include) {
                            lease.requirePermission("input.text")
                            if (surface.id != "main") throw Rejection("UNSUPPORTED_DISPLAY")
                            KeyboardFocus.current()
                        } else {
                            null
                        }
                    val connection = if ("ime" in include) ui.currentIme() else null
                    if (p.has("compact") && "nodes" !in include) throw Rejection("INVALID_ARGUMENT")
                    val query = obj("surfaceId" to surface.id)
                    if (p.has("compact")) query.add("compact", p["compact"])
                    val tree = if ("nodes" in include) ui.invoke("ui.tree", query) else null
                    // A transition without a root remains distinguishable from a failed traversal.
                    if (tree != null && tree["ok"]?.asBoolean != true) {
                        val code = tree["code"]?.asString ?: "UI_TREE_UNAVAILABLE"
                        if (code != "NO_WINDOW") throw Rejection(code)
                    }
                    val image =
                        if ("image" in include) {
                            screenshots.capture(surface, p["maxImageBytes"]?.asLong ?: Long.MAX_VALUE)
                        } else {
                            null
                        }
                    val nodes = tree?.getAsJsonArray("nodes")
                    val ime =
                        if (connection != null && nodes != null) {
                            try {
                                ui.observeIme(nodes, connection)
                            } catch (_: Exception) {
                                null
                            }
                        } else {
                            null
                        }
                    val view =
                        Viewpoint(
                            surface,
                            before,
                            nodes?.map { it.asJsonObject.text("ref") }?.toSet() ?: emptySet(),
                            editorId = editorId,
                            ime = ime,
                        )
                    synchronized(gate) {
                        val owner = current(id)
                        if (image != null) {
                            if (!displays.matches(surface)) throw Rejection("GEOMETRY_CHANGED")
                            val held = leases.values.sumOf { it.screenshot?.bytes?.size ?: 0 }
                            if (held - (owner.screenshot?.bytes?.size ?: 0) + image.bytes.size > 16 * 1024 * 1024) {
                                throw Rejection("SNAPSHOT_BUSY")
                            }
                            owner.screenshot = image
                        }
                        owner.ledger.remember(view)
                    }
                    return surface.json().apply {
                        if (image != null) add("image", obj("blobId" to image.id, "mimeType" to "image/png"))
                        addProperty("observationId", view.id)
                        if (editorId != null) addProperty("editorId", editorId)
                        if (ime != null) addProperty("imeConnectionId", ime.id)
                        if (tree != null) {
                            if (tree.has("compact")) add("compact", tree["compact"])
                            add("nodes", nodes ?: JsonArray())
                            addProperty("truncated", tree["truncated"]?.asBoolean ?: true)
                        }
                    }
                }

                "blob.open" -> {
                    return synchronized(gate) {
                        current(id).screenshot?.open(p.text("blobId")) ?: throw Rejection("BLOB_UNAVAILABLE")
                    }
                }

                "media.open" -> {
                    lease.requirePermission(p.text("capability"))
                    val surface = p["surfaceId"]?.let { displays.get(it.asString) }
                    val result =
                        media.open(id, p, surface, channel.negotiatedFormats, { type, data ->
                            synchronized(gate) {
                                lease.emit(type, data)
                            }
                        }, lease::picture)
                    synchronized(gate) {
                        if (lease.connection !== this || closed || lease.expires <= now ||
                            (surface != null && !displays.matches(surface))
                        ) {
                            media.control(id, "media.close", result)
                            throw Rejection("SESSION_EXPIRED")
                        }
                    }
                    return result
                }

                "media.requestKeyframe", "media.close", "media.configure" -> {
                    return media.control(id, req.method, p)
                }

                "android.invoke" -> {
                    val name = p.text("operation")
                    if (name == "runtime.health") {
                        lease.requirePermission("diagnostics")
                        return synchronized(gate) {
                            obj(
                                "companion" to bridge.describe(),
                                "activeSessions" to leases.size,
                                "hasControl" to (id == control.owner),
                                "leaseRemainingMs" to (lease.expires - now).coerceAtLeast(0L),
                                "queued" to jobs.queue.size,
                                "tracks" to media.health(id),
                            )
                        }
                    }
                    if (name == "media.health") return obj("tracks" to media.health(id))
                    return operations.invoke(id, name, p.getAsJsonObject("params"), lease.permissions) {
                        synchronized(gate) {
                            current(id)
                            if (!control.holds(id, epoch ?: 0L)) throw Rejection("CONTROL_LOST")
                        }
                    }
                }
            }
            synchronized(gate) {
                current(id)
                return when (req.method) {
                    "session.renew" -> {
                        lease.expires = now + LEASE_MS
                        obj("leaseMs" to LEASE_MS)
                    }

                    "session.close" -> {
                        retire(lease)
                        obj("ok" to true)
                    }

                    "control.release" -> {
                        if (!control.holds(id, epoch ?: 0L)) throw Rejection("CONTROL_LOST")
                        release(lease)
                        obj("ok" to true)
                    }

                    "act" -> {
                        ledger.submit(p) { record ->
                            if (!control.holds(id, epoch ?: 0L)) throw Rejection("CONTROL_LOST")
                            val view = ledger.observe(p.text("observationId"), now)
                            writer.execute { execute(lease, record, view, p) }
                        }
                    }

                    "cancel" -> {
                        ledger.lookup(p.text("actionId")).also { it.cancelled.set(true) }.current()
                    }

                    "events.ack" -> {
                        val seq = p["seq"].asLong
                        if (seq > lease.seq) throw Rejection("EVENT_CURSOR_INVALID")
                        lease.history.keys
                            .filter { it <= seq }
                            .forEach { lease.historySize -= lease.history.remove(it)!!.length }
                        obj("ok" to true)
                    }

                    else -> {
                        throw Rejection("CAPABILITY_UNAVAILABLE")
                    }
                }
            }
        }
    }

    private fun execute(
        lease: Lease,
        record: ActionRecord,
        view: Viewpoint,
        p: JsonObject,
    ) {
        val epoch = p["controlEpoch"].asLong

        fun checkActive() {
            if (record.cancelled.get()) throw Rejection("CANCELLED")
            synchronized(gate) {
                if (lease.expires <= now || !control.holds(lease.id, epoch)) throw Rejection("CONTROL_LOST")
            }
            if (!displays.matches(view.surface)) throw Rejection("STALE_OBSERVATION")
        }
        val previous = input.injected
        var dispatched = false
        try {
            checkActive()
            synchronized(gate) { lease.ledger.observe(view.id, now) }
            val matched = actions.run(p, view, epoch, lease::requirePermission, ::checkActive) { dispatched = true }
            synchronized(gate) { lease.emit("action.changed", record.finish(if (matched) "matched" else "dispatched", injected = true)) }
        } catch (e: LinkageError) {
            resetInput()
            synchronized(gate) { lease.emit("action.changed", record.finish(if (dispatched) "unknown" else "rejected", "API_UNAVAILABLE")) }
        } catch (e: Exception) {
            val partial = input.injected != previous
            if (dispatched) resetInput()
            val code = reason(e)
            val status =
                when {
                    code == "CANCELLED" -> "cancelled"
                    partial -> "unknown"
                    dispatched && e !is Rejection && e !is IllegalArgumentException -> "unknown"
                    else -> "rejected"
                }
            synchronized(gate) {
                lease.emit(
                    "action.changed",
                    record.finish(
                        status,
                        code,
                        if (partial) {
                            true
                        } else if (!dispatched) {
                            false
                        } else {
                            null
                        },
                    ),
                )
            }
        }
    }

    private fun reason(e: Exception): String =
        when (e) {
            is Rejection -> {
                e.reason
            }

            is java.util.concurrent.TimeoutException -> {
                "COMPANION_TIMEOUT"
            }

            is SecurityException -> {
                "PERMISSION_DENIED"
            }

            is IllegalArgumentException, is NullPointerException, is ClassCastException -> {
                "INVALID_ARGUMENT"
            }

            is UnsupportedOperationException -> {
                "CAPABILITY_UNAVAILABLE"
            }

            else -> {
                Log.w("ReinKitSessions", "Request failed: ${e.javaClass.simpleName} at ${e.stackTrace.firstOrNull()}")
                "BACKEND_FAILED"
            }
        }

    companion object {
        private const val LEASE_MS = 15000L
    }
}

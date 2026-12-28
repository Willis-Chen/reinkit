package dev.reinkit.shell.ui

import android.app.Notification
import android.app.PendingIntent
import android.content.Context
import android.os.SystemClock
import android.util.Log
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityWindowInfo
import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import dev.reinkit.core.ImeBinding
import dev.reinkit.core.UiEventIdentity
import dev.reinkit.core.UiSelector
import dev.reinkit.core.uiDelta
import dev.reinkit.ipc.IAppCapabilities
import dev.reinkit.platform.ui.result
import dev.reinkit.platform.ui.uiEvent
import dev.reinkit.shell.system.Commands
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

internal class UiSource(
    context: Context,
    private val peer: () -> IAppCapabilities?,
    private val event: (JsonObject) -> Unit,
    private val rule: (Long, String, JsonObject) -> Unit,
) {
    private val notices = linkedMapOf<String, Pair<JsonObject, PendingIntent?>>()
    private val shell = Automation(context, ::onEvent)

    @Volatile private var shellFailure: String? = null
    private val worker = Executors.newSingleThreadScheduledExecutor()
    private val pending = AtomicBoolean()
    private val gate = Any()
    private var rules = listOf<UiRule>()
    private val seen = linkedMapOf<UiEventIdentity, Long>()

    fun capabilities(): JsonObject {
        val state = status()
        val app = state["app"]?.asBoolean == true
        val editor = state["editor"]?.asBoolean == true
        val available = app || shell.active

        fun capability(value: String) = JsonObject().apply { addProperty("state", value) }
        return JsonObject().apply {
            add("ui.observe", capability(if (available) "ready" else "unavailable").apply { add("constraints", state) })
            add("ui.app", capability(if (app) "ready" else "needsConsent"))
            add(
                "ui.shell",
                capability(if (shell.active) "ready" else "unavailable").apply {
                    if (!shell.active) shellFailure?.let { addProperty("reason", it) }
                },
            )
            add("input.ime", capability(if (editor) "ready" else "unavailable"))
        }
    }

    private fun status(): JsonObject {
        val app =
            try {
                callApp("ui.status", JsonObject())
            } catch (e: Exception) {
                Log.w("ReinKitUi", "Companion status: ${e.javaClass.simpleName}")
                result(false, "APP_UNAVAILABLE")
            }
        return result(true).apply {
            for (key in listOf("ime", "app", "editor")) addProperty(key, app[key]?.asBoolean == true)
            addProperty("shell", shell.active)
            addProperty("nativeCompact", if (get("app").asBoolean) app["nativeCompact"]?.asBoolean == true else shell.active)
        }
    }

    val canScreenshot get() = shell.active

    fun screenshot() = shell.obtain().takeScreenshot()

    fun connect(): Boolean =
        try {
            shell.obtain()
            shellFailure = null
            true
        } catch (e: Exception) {
            val cause = generateSequence<Throwable>(e) { it.cause }.last()
            val busy =
                runCatching {
                    Commands
                        .run("dumpsys", "accessibility", timeoutMs = 900)
                        .lineSequence()
                        .any { it.trimStart().startsWith("Ui Automation[", ignoreCase = true) }
                }.getOrDefault(false)
            shellFailure =
                when {
                    busy -> "automation_busy"
                    cause is SecurityException -> "automation_denied"
                    else -> "automation_unavailable"
                }
            Log.w("ReinKitUi", "UiAutomation unavailable: $shellFailure (${cause.javaClass.simpleName})")
            false
        }

    private fun callApp(
        method: String,
        params: JsonObject,
    ): JsonObject {
        val remote = peer() ?: return result(false, "APP_UNAVAILABLE")
        return JsonParser.parseString(remote.ui(method, params.toString())).asJsonObject
    }

    private fun access(
        method: String,
        p: JsonObject,
    ): JsonObject {
        val ref = p["ref"]?.asString ?: p.getAsJsonObject("target")?.get("ref")?.asString
        val mode = p["backend"]?.asString ?: "auto"
        require(mode in setOf("app", "shell", "auto", "ime"))
        val automatic = mode == "auto" && ref == null
        val appStatus = if (automatic) status() else null
        val backend =
            when {
                mode != "auto" -> mode
                ref != null -> ref.substringBefore("-")
                method == "typeText" && appStatus?.get("editor")?.asBoolean == true -> "ime"
                appStatus?.get("app")?.asBoolean == true -> "app"
                else -> "shell"
            }
        return when (backend) {
            "ime" -> if (method == "typeText") callApp("ime.commit", p) else result(false, "INVALID_BACKEND")
            "app" -> callApp(method, p)
            "shell" -> if (connect()) shell.nodes.invoke(method, p) else result(false, "AUTOMATION_UNAVAILABLE")
            else -> result(false, "STALE_NODE")
        }
    }

    private fun focusedWindow(): Int? {
        val snapshot = invoke("ui.windows", JsonObject())
        if (snapshot["truncated"]?.asBoolean != false) return null
        val window =
            snapshot.getAsJsonArray("windows").map { it.asJsonObject }.singleOrNull { it["focused"].asBoolean } ?: return null
        return window["windowId"].asInt.takeIf {
            window["active"].asBoolean && window["type"].asInt == AccessibilityWindowInfo.TYPE_APPLICATION
        }
    }

    // Read-only, including when an old companion does not understand ime.observe.
    fun currentIme(): String? =
        try {
            callApp("ime.observe", JsonObject())["imeConnectionId"]?.asString
        } catch (_: Exception) {
            null
        }

    // Bracket the tree/image with the same connection. Never infer it from keyboard visibility.
    fun observeIme(
        nodes: JsonArray,
        before: String,
    ): ImeBinding? {
        if (nodes.size() == 0) return null
        val state = callApp("ime.observe", JsonObject())
        if (state["imeConnectionId"]?.asString != before) return null
        val root = nodes[0].asJsonObject
        if (root["sensitive"].asBoolean || nodes.any { it.asJsonObject.run { get("focused").asBoolean && get("sensitive").asBoolean } }) {
            return null
        }
        val window = root["windowId"].asInt
        if (state["package"] != root["package"] || window != focusedWindow()) return null
        val editors = nodes.map { it.asJsonObject }.filter { it["focused"].asBoolean && it["editable"].asBoolean }
        if (editors.size > 1 ||
            editors.any {
                it["sensitive"].asBoolean || !it["visible"].asBoolean || !it["enabled"].asBoolean ||
                    it["windowId"].asInt != window || it["package"] != state["package"]
            }
        ) {
            return null
        }
        return ImeBinding(before, window)
    }

    fun commitIme(
        binding: ImeBinding,
        params: JsonObject,
    ): JsonObject {
        if (binding.windowId != focusedWindow()) return result(false, "STALE_EDITOR")
        params.addProperty("imeConnectionId", binding.id)
        return callApp("ime.commitObserved", params)
    }

    fun observe(surfaceId: String): JsonArray {
        val view = query("ui.tree", JsonObject().apply { addProperty("surfaceId", surfaceId) })
        return view.getAsJsonArray("nodes") ?: JsonArray()
    }

    fun invoke(
        method: String,
        params: JsonObject,
    ): JsonObject =
        when (method) {
            "ui.status" -> {
                status()
            }

            "ui.windows" -> {
                access(method, params)
            }

            "ui.tree", "ui.find", "ui.wait", "ui.stable" -> {
                query(method, params)
            }

            "ui.rules" -> {
                synchronized(gate) { result(true).apply { addProperty("armed", rules.size) } }
            }

            "ui.notifications" -> {
                synchronized(notices) {
                    result(true).apply { add("notifications", JsonArray().apply { notices.values.forEach { add(it.first) } }) }
                }
            }

            "ui.notifications.clear" -> {
                synchronized(notices) {
                    notices.clear()
                    result(true)
                }
            }

            "ui.notification.open" -> {
                openNotice(params)
            }

            "ime.status", "ime.edit", "ime.action" -> {
                callApp(method, params)
            }

            "typeText", "activate", "ui.activate", "ui.focus", "ui.clearFocus", "ui.longClick", "ui.check", "ui.scroll", "ui.setText" -> {
                access(
                    method,
                    params,
                )
            }

            else -> {
                result(false, "UNSUPPORTED_ACTION")
            }
        }

    private fun query(
        method: String,
        p: JsonObject,
    ): JsonObject {
        val wait = method == "ui.wait" || method == "ui.stable"
        val compact = p["compact"]
        require(compact == null || (compact.isJsonPrimitive && compact.asJsonPrimitive.isBoolean))
        val selector = if (method == "ui.find" || method == "ui.wait") UiSelector(p.getAsJsonObject("selector") ?: JsonObject()) else null
        val deadline = SystemClock.elapsedRealtime() + (p["timeoutMs"]?.asLong ?: 2500L).coerceIn(0, 8000)
        var previous: JsonArray? = null
        var changed = SystemClock.elapsedRealtime()
        do {
            val read = JsonObject()
            for (k in listOf("backend", "surfaceId", "allWindows", "compact")) if (p.has(k)) read.add(k, p[k])
            val result = access("ui.tree", read)
            val nodes = result.getAsJsonArray("nodes")
            if (nodes != null) {
                if (compact != null && result["compact"] != compact) return result(false, "UNSUPPORTED_TREE_MODE")
                val selected = if (selector == null) nodes else JsonArray().apply { selector.select(nodes).forEach { add(it) } }
                if (method == "ui.stable") {
                    val now = SystemClock.elapsedRealtime()
                    if (previous != selected) changed = now
                    previous = selected
                    if (now - changed >= (p["quietMs"]?.asLong ?: 300L).coerceIn(50, 5000) && !result["truncated"].asBoolean) return result
                } else if (!wait ||
                    if (p["gone"]?.asBoolean == true) selected.size() == 0 && !result["truncated"].asBoolean else selected.size() > 0
                ) {
                    if (p.has("known")) {
                        result.remove("nodes")
                        result.add("delta", uiDelta(selected, p.getAsJsonArray("known")))
                    } else if (selector != null) {
                        result.add("nodes", selected)
                    }
                    return result
                }
            } else if (!wait || result["code"]?.asString != "NO_WINDOW") {
                return result
            }
            val left = deadline - SystemClock.elapsedRealtime()
            if (left <= 0) break
            Thread.sleep(minOf(120L, left))
        } while (true)
        return result(false, "WAIT_TIMEOUT")
    }

    private fun onEvent(raw: AccessibilityEvent) {
        try {
            captureEvent(raw)
        } catch (e: Exception) {
            Log.w("ReinKitUi", "Event capture failed: ${e.javaClass.simpleName}")
        }
    }

    private fun captureEvent(raw: AccessibilityEvent) {
        val data = uiEvent(raw, "shell")
        val notice = raw.parcelableData as? Notification
        if (notice != null) {
            val id = UUID.randomUUID().toString()
            data.addProperty("notificationId", id)
            synchronized(notices) {
                if (notices.size >= 32) notices.remove(notices.keys.first())
                notices[id] = data to notice.contentIntent
            }
        }
        appEvent(data)
    }

    private fun openNotice(params: JsonObject): JsonObject {
        val target =
            synchronized(
                notices,
            ) { notices.remove(params["notificationId"].asString)?.second } ?: return result(false, "NO_NOTIFICATION")
        return try {
            target.send()
            result(true)
        } catch (_: PendingIntent.CanceledException) {
            result(false, "STALE_NOTIFICATION")
        }
    }

    fun appEvent(json: JsonObject) {
        try {
            deliver(json)
        } catch (e: Exception) {
            Log.w("ReinKitUi", "Event dispatch failed: ${e.javaClass.simpleName}")
        }
    }

    private fun deliver(json: JsonObject) {
        val key = UiEventIdentity.from(json) ?: return
        val kind = key.kind
        if (kind == "other") return
        synchronized(gate) {
            if (json.has("uptimeMs") && kind != "notification" && seen.containsKey(key)) return
            if (seen.size >= 64) seen.remove(seen.keys.first())
            seen[key] = SystemClock.uptimeMillis()
        }
        event(json)
        if (kind in setOf("window", "windows", "content")) scheduleRules()
    }

    private data class UiRule(
        val epoch: Long,
        val pkg: String,
        val selector: UiSelector,
        val method: String,
    )

    fun setRules(
        epoch: Long,
        params: JsonObject,
    ): JsonObject {
        val requested = params.getAsJsonArray("rules")
        require(requested.size() <= 16)
        val next =
            requested.map {
                val row = it.asJsonObject
                val selector = row.getAsJsonObject("selector")
                require(selector.size() > 0 && !selector.has("index"))
                val pkg = row["package"].asString
                require(
                    pkg.isNotBlank() && pkg != "android" && !pkg.endsWith(".permissioncontroller") && !pkg.endsWith(".packageinstaller"),
                )
                val action = row["action"].asString
                require(action in setOf("ui.activate", "ui.focus", "ui.longClick"))
                UiRule(epoch, pkg, UiSelector(selector), action)
            }
        synchronized(gate) { rules = next }
        scheduleRules()
        return result(true)
    }

    fun clearRules() {
        synchronized(gate) { rules = emptyList() }
    }

    private fun scheduleRules() {
        if (synchronized(gate) { rules.isEmpty() } || !pending.compareAndSet(false, true)) return
        worker.schedule({
            try {
                val current = synchronized(gate) { rules }
                if (current.isNotEmpty()) {
                    val snapshot = access("ui.tree", JsonObject())
                    if (snapshot["truncated"]?.asBoolean == false) {
                        for (entry in current) {
                            val node = entry.selector.select(snapshot.getAsJsonArray("nodes")).singleOrNull() ?: continue
                            if (node["package"].asString != entry.pkg || !node["visible"].asBoolean || node["sensitive"].asBoolean) continue
                            val armed =
                                synchronized(gate) {
                                    if (rules !== current) {
                                        false
                                    } else {
                                        rules = current - entry
                                        true
                                    }
                                }
                            if (armed) rule(entry.epoch, entry.method, JsonObject().apply { add("ref", node["ref"]) })
                            break
                        }
                    }
                }
            } catch (e: Exception) {
                Log.w("ReinKitUi", "Rule check failed: ${e.javaClass.simpleName}")
            } finally {
                pending.set(false)
            }
        }, 100, TimeUnit.MILLISECONDS)
    }
}

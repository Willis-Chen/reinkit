package dev.reinkit.shell.input

import com.google.gson.JsonObject
import dev.reinkit.core.Rejection
import dev.reinkit.core.Surface
import dev.reinkit.core.Viewpoint
import dev.reinkit.platform.text
import dev.reinkit.shell.ui.UiSource

/** Dispatch a single authorized action. Never switch input backends after an ambiguous write. */
internal class ActionDispatcher(
    private val input: InputDriver,
    private val ui: UiSource,
    private val matches: (Surface) -> Boolean,
) {
    fun run(
        p: JsonObject,
        view: Viewpoint,
        epoch: Long,
        need: (String) -> Unit,
        checkActive: () -> Unit,
        dispatching: () -> Unit,
    ): Boolean {
        val action = p.getAsJsonObject("action")
        val type = action.text("type")
        val params =
            if (action.has("params")) {
                if (action.text("version") != "1") throw Rejection("VERSION_UNSUPPORTED")
                action.getAsJsonObject("params")
            } else {
                action
            }
        val ref = params["ref"]?.asString ?: params.getAsJsonObject("target")?.get("ref")?.asString
        if (ref != null && ref !in view.refs) throw Rejection("STALE_NODE")
        val method = if (type == "tap" && ref != null) "activate" else type
        if (method in
            setOf("typeText", "input.keys", "input.paste", "ui.setText", "ime.edit", "ime.action")
        ) {
            need("input.text")
        }
        if (method == "keyboard.press") {
            need("input.text")
            if (view.surface.id != "main") throw Rejection("UNSUPPORTED_DISPLAY")
        }
        // Only callers that explicitly observed an editor bind their write to its identity.
        if (view.editorId != null && method in setOf("keyboard.press", "input.keys", "ime.edit") &&
            KeyboardFocus.current() != view.editorId
        ) {
            throw Rejection("STALE_EDITOR")
        }
        if (method == "input.paste") need("clipboard")
        if (method.startsWith("ime.") && method !in setOf("ime.edit", "ime.action")) throw Rejection("UNSUPPORTED_ACTION")
        if (method.startsWith("ui.") && method !in uiWrites) throw Rejection("UNSUPPORTED_ACTION")
        if (method.startsWith("ui.") || method == "activate") need("ui.observe")
        if (method == "input.hideKeyboard") {
            need("ui.observe")
            if (view.surface.id != "main") throw Rejection("UNSUPPORTED_DISPLAY")
            // BACK is only valid for the same IME over the same focused window.
            val snapshot = ui.invoke("ui.windows", JsonObject())
            val windows = snapshot.getAsJsonArray("windows")?.map { it.asJsonObject }
            if (windows == null || snapshot["truncated"]?.asBoolean != false ||
                windows.singleOrNull { it["ime"].asBoolean }?.get("windowId") != params["imeId"] ||
                windows.singleOrNull { it["focused"].asBoolean }?.get("windowId") != params["focusId"] ||
                !params.has("imeId") || !params.has("focusId")
            ) {
                throw Rejection("STALE_KEYBOARD")
            }
        }
        val expected = p.getAsJsonObject("expect")

        fun focused(): Boolean {
            val nodes = ui.observe(view.surface.id)
            if (nodes.size() == 0) throw Rejection("OBSERVATION_UNAVAILABLE")
            return matches(view.surface) &&
                nodes.any {
                    val node = it.asJsonObject
                    node["focused"]?.asBoolean == true && node["role"] == expected["role"]
                }
        }
        if (expected != null) {
            need("ui.observe")
            if (focused()) throw Rejection("ALREADY_SATISFIED")
        }
        val nodeAction = method.startsWith("ui.") || method.startsWith("ime.") || method == "activate" || method == "typeText"
        val needsDefaultDisplay = nodeAction && (ref == null || method.startsWith("ime."))
        if (needsDefaultDisplay && view.surface.id != "main") {
            throw Rejection("UNSUPPORTED_DISPLAY")
        }
        checkActive()
        dispatching()
        if (nodeAction) {
            val scoped = params.deepCopy().apply { addProperty("surfaceId", view.surface.id) }
            val ime = view.ime
            val outcome =
                when {
                    method == "ui.rules.set" -> ui.setRules(epoch, scoped)
                    method == "typeText" && ime != null -> ui.commitIme(ime, scoped)
                    else -> ui.invoke(method, scoped)
                }
            if (outcome["ok"]?.asBoolean == false) throw Rejection(outcome["code"]?.asString ?: "UI_REJECTED")
        } else {
            input.execute(if (method == "input.hideKeyboard") "input.back" else method, params, view.surface, checkActive)
        }
        // One fresh focus observation. Lack of evidence never causes a retry.
        return expected != null && runCatching { focused() }.getOrDefault(false)
    }

    companion object {
        private val uiWrites =
            setOf(
                "ui.rules.set",
                "ui.notifications.clear",
                "ui.notification.open",
                "ui.activate",
                "ui.focus",
                "ui.clearFocus",
                "ui.longClick",
                "ui.check",
                "ui.scroll",
                "ui.setText",
            )
    }
}

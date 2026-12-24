package dev.reinkit.shell

import android.content.Context
import com.google.gson.JsonObject
import dev.reinkit.core.Rejection
import dev.reinkit.platform.obj
import dev.reinkit.platform.text
import dev.reinkit.shell.application.ApplicationOps
import dev.reinkit.shell.audio.AudioSource
import dev.reinkit.shell.diagnostics.Diagnostics
import dev.reinkit.shell.files.FileOps
import dev.reinkit.shell.input.InputDriver
import dev.reinkit.shell.network.NetworkSource
import dev.reinkit.shell.system.DeviceOps
import dev.reinkit.shell.system.DeviceState
import dev.reinkit.shell.ui.UiSource

internal class Operations(
    private val context: Context,
    private val bridge: CompanionBridge,
    private val input: InputDriver,
    private val ui: UiSource,
    private val audio: AudioSource,
    appEvent: (JsonObject) -> Unit,
    deviceEvent: (JsonObject) -> Unit,
    diagnosticsEvent: (String, JsonObject) -> Unit,
    fileEvent: (String, JsonObject) -> Unit,
) {
    private val network =
        NetworkSource(context, bridge::peer)
    private val device =
        DeviceOps(context, bridge::peer, deviceEvent)
    val diagnostics =
        Diagnostics(context, diagnosticsEvent)
    val files =
        FileOps(fileEvent)
    val apps =
        ApplicationOps(context, appEvent)

    fun invoke(
        sessionId: String,
        name: String,
        p: JsonObject,
        permissions: Set<String>,
        write: () -> Unit,
    ): JsonObject {
        fun need(scope: String) {
            if (scope !in permissions) throw Rejection("PERMISSION_DENIED")
        }
        if (name == "device.state") {
            return DeviceState.collect(p, ::need) { section ->
                when (section) {
                    "network" -> network.invoke("network.status", JsonObject(), write)
                    "ime" -> device.invoke("ime.list", JsonObject(), ::need, write)
                    else -> device.invoke("device.$section", JsonObject(), ::need, write)
                }
            }
        }
        if (name == "device.windows") {
            val result = device.invoke(name, p, ::need, write)
            if ("ui.observe" in permissions) {
                val windows = ui.invoke("ui.windows", JsonObject())
                if (windows["ok"]?.asBoolean == true) {
                    result.add("windows", windows["windows"])
                    result.add("truncated", windows["truncated"])
                } else {
                    result.add("windowsUnavailable", windows["code"])
                }
            } else {
                result.addProperty("windowsUnavailable", "UI_OBSERVE_REQUIRED")
            }
            return result
        }
        if (name.startsWith("device.") || (name.startsWith("ime.") && name != "ime.status")) {
            return device.invoke(name, p, ::need, write)
        }
        if (name.startsWith("diagnostics.")) {
            need("diagnostics")
            return diagnostics.invoke(sessionId, name, p, write)
        }
        if (name.startsWith("files.")) {
            need("files")
            return files.invoke(sessionId, name, p, write)
        }
        if (name.startsWith("network.")) {
            need("network")
            return network.invoke(name, p, write)
        }
        if (name.startsWith("app.")) {
            need("app.manage")
            return apps.invoke(name, p, write)
        }
        return when (name) {
            "ui.status", "ui.windows", "ui.tree", "ui.find", "ui.wait", "ui.stable", "ui.notifications", "ui.rules", "ime.status" -> {
                need("ui.observe")
                ui.invoke(name, p)
            }

            "clipboard.get" -> {
                need("clipboard")
                obj("text" to input.clipboard())
            }

            "clipboard.set" -> {
                need("clipboard")
                write()
                input.copy(p.text("text"))
                obj("ok" to true)
            }

            "audio.status", "audio.routes" -> {
                if (permissions.none { it.startsWith("audio.") }) throw Rejection("PERMISSION_DENIED")
                audio.invoke(name, p).apply {
                    if (name == "audio.status") keySet().removeAll { it !in permissions && it != "audio.inject" }
                }
            }

            "audio.consent", "audio.stop", "audio.play" -> {
                val scope = if (name == "audio.play") "audio.output" else p.text("capability")
                require(scope in setOf("audio.playback", "audio.microphone", "audio.output"))
                need(scope)
                write()
                audio.invoke(name, p)
            }

            else -> {
                throw Rejection("OPERATION_UNKNOWN")
            }
        }
    }
}

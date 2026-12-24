package dev.reinkit.shell.system

import android.content.Context
import android.os.Build
import android.os.SystemClock
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import dev.reinkit.core.Rejection
import dev.reinkit.core.SystemPolicy
import dev.reinkit.ipc.IAppCapabilities
import dev.reinkit.platform.DeviceInfo
import dev.reinkit.platform.bool
import dev.reinkit.platform.int
import dev.reinkit.platform.obj
import dev.reinkit.platform.text
import java.io.File
import java.util.Locale
import java.util.TimeZone

internal class DeviceOps(
    private val context: Context,
    private val peer: () -> IAppCapabilities?,
    private val changed: (JsonObject) -> Unit,
) {
    private val sdk = Build.VERSION.SDK_INT
    private val mutation = Any()

    fun invoke(
        name: String,
        p: JsonObject,
        need: (String) -> Unit,
        write: () -> Unit,
    ): JsonObject {
        val ime = name.startsWith("ime.")
        if (ime) need("ime.manage")
        val read = name in reads
        if (!ime) need(if (read) "device.read" else "device.manage")
        if (read) return read(name, p)
        return synchronized(mutation) {
            write()
            val result = update(name, p, write)
            changed(obj("operation" to name, "atMs" to SystemClock.elapsedRealtime()))
            result
        }
    }

    private fun read(
        name: String,
        p: JsonObject,
    ): JsonObject =
        when (name) {
            "device.info" -> {
                DeviceInfo.hardware(context).apply {
                    SystemPolicy.romProperty(Build.BRAND)?.let { key ->
                        val rom = prop(key).ifBlank { if (key.endsWith("oplusrom")) prop("ro.build.version.opporom") else "" }
                        if (rom.isNotEmpty()) addProperty("rom", rom)
                    }
                }
            }

            "device.sensors", "device.sim" -> {
                val app = peer() ?: throw Rejection("COMPANION_UNAVAILABLE")
                JsonParser.parseString(app.platform(name, "{}")).asJsonObject
            }

            "device.power" -> {
                withApp("device.power") { DeviceInfo.power(context) }
            }

            "device.displays" -> {
                DeviceInfo.displays(context)
            }

            "device.resources" -> {
                resources()
            }

            "device.clock" -> {
                DeviceInfo.clock().apply {
                    prop("persist.sys.timezone").takeIf { it.isNotEmpty() }?.let { addProperty("timeZone", it) }
                    addProperty(
                        "locales",
                        prop("persist.sys.locale").ifBlank { prop("ro.product.locale") }.ifBlank { get("locales").asString },
                    )
                }
            }

            "device.rotation" -> {
                obj(
                    "auto" to (get("system.accelerometer_rotation") == "1"),
                    "userRotation" to get("system.user_rotation")?.toIntOrNull(),
                    "displays" to DeviceInfo.displays(context)["displays"],
                )
            }

            "device.setting.get" -> {
                val key = p.text("key")
                SystemPolicy.validate(key, brand = Build.BRAND)
                obj("key" to key, "value" to get(key))
            }

            "device.volume" -> {
                volume(p)
            }

            "device.windows" -> {
                val tasks = SystemPolicy.windowTasks(activities())
                obj("multiWindowTasks" to tasks.map { it.id }, "tasks" to tasks)
            }

            "ime.list" -> {
                methods()
            }

            else -> {
                throw Rejection("OPERATION_UNKNOWN")
            }
        }

    private fun update(
        name: String,
        p: JsonObject,
        write: () -> Unit,
    ): JsonObject {
        when (name) {
            "device.setting.set", "device.setting.delete" -> {
                val key = p.text("key")
                val value = if (name.endsWith(".set")) p.text("value") else null
                SystemPolicy.validate(key, value, Build.BRAND)
                if (key in setOf("secure.float_task_state", "system.single_hand_screen_zoom") &&
                    get(key) == null
                ) {
                    throw Rejection("ROM_UNSUPPORTED")
                }
                change(key, value)
                return obj("key" to key, "value" to get(key))
            }

            "device.volume.set" -> {
                return volume(p, true)
            }

            "device.rotation.set" -> {
                val rotation = if (p.bool("auto")) null else p.int("rotation", 0..3)
                if (sdk >= 30) {
                    if (rotation == null) {
                        Commands.run("wm", "user-rotation", "free")
                    } else {
                        Commands.run("wm", "user-rotation", "lock", rotation.toString())
                    }
                } else {
                    if (rotation != null) change("system.user_rotation", rotation.toString())
                    change("system.accelerometer_rotation", if (rotation == null) "1" else "0")
                }
                return read("device.rotation", p)
            }

            "device.density" -> {
                Commands.run("wm", "density", if (p.bool("reset", false)) "reset" else p.int("dpi", 100..1000).toString())
            }

            "device.size" -> {
                Commands.run(
                    "wm",
                    "size",
                    if (p.bool("reset", false)) {
                        "reset"
                    } else {
                        "${p.int("width",320..8192)}x${p.int(
                            "height",
                            320..8192,
                        )}"
                    },
                )
            }

            "device.statusBar" -> {
                Commands.run(
                    "cmd",
                    "statusbar",
                    when (p.text("panel")) {
                        "notifications" -> "expand-notifications"
                        "quickSettings" -> "expand-settings"
                        "closed" -> "collapse"
                        else -> throw IllegalArgumentException()
                    },
                )
            }

            "device.unlock" -> {
                if (withApp("device.power") { DeviceInfo.power(context) }["secure"].asBoolean) throw Rejection("USER_UNLOCK_REQUIRED")
                Commands.run("wm", "dismiss-keyguard")
                return withApp("device.power") { DeviceInfo.power(context) }
            }

            "device.locale" -> {
                val tags = p.text("locales").split(",")
                require(tags.size in 1..8 && tags.all { it.length in 2..48 && Locale.forLanguageTag(it).toLanguageTag().equals(it, true) })
                if (sdk < 37 || tags.size != 1) throw Rejection("USE_LOCALE_SETTINGS")
                Commands.run("cmd", "locale", "set-device-locale", tags.single())
                if (!Commands.run("cmd", "locale", "get-device-locale").equals(tags.single(), true)) throw Rejection("LOCALE_NOT_APPLIED")
            }

            "device.timeZone" -> {
                val zone = p.text("timeZone")
                require(zone in TimeZone.getAvailableIDs())
                if (get("global.auto_time_zone") == "1") throw Rejection("AUTOMATIC_TIME_ZONE")
                Commands.run("cmd", "alarm", "set-timezone", zone)
            }

            "device.time" -> {
                val ms = p.text("epochMs").toLong()
                require(ms in 946684800000L..4102444800000L)
                if (get("global.auto_time") == "1") throw Rejection("AUTOMATIC_TIME")
                Commands.run("cmd", "alarm", "set-time", ms.toString())
            }

            "device.settings.open" -> {
                val screen = p.text("screen")
                require(screen in panels)
                Commands.run("am", "start", "-a", "android.settings.$screen")
            }

            "device.window.fullscreen" -> {
                val id = p.int("taskId", 1..Int.MAX_VALUE)
                require(id in tasks())
                write()
                if (sdk < 29) {
                    Commands.run("am", "stack", "move-task", id.toString(), "1", "true")
                } else {
                    Commands.run("am", "task", "resize", id.toString(), "0", "0", "0", "0")
                }
                if (id in tasks()) throw Rejection("MULTI_WINDOW_UNSUPPORTED")
            }

            "device.reboot" -> {
                require(p.bool("confirm"))
                Commands.run("svc", "power", "reboot")
            }

            "ime.set", "ime.enable", "ime.disable" -> {
                val id = p.text("id")
                require(id in installed())
                val command = name.substringAfter(".")
                write()
                Commands.run("ime", command, id)
                val result = methods()
                val enabled = result.getAsJsonArray("enabled").any { it.asString == id }
                if ((command == "set" && result["selected"]?.asString != id) ||
                    (command != "disable") != enabled
                ) {
                    throw Rejection("IME_CHANGE_FAILED")
                }
                return result
            }

            else -> {
                throw Rejection("OPERATION_UNKNOWN")
            }
        }
        return obj("dispatched" to true)
    }

    private fun withApp(
        operation: String,
        local: () -> JsonObject,
    ): JsonObject =
        try {
            local()
        } catch (denied: SecurityException) {
            val app = peer() ?: throw Rejection("COMPANION_UNAVAILABLE")
            JsonParser.parseString(app.platform(operation, "{}")).asJsonObject
        }

    private fun resources() =
        withApp("device.resources") { DeviceInfo.resources(context) }.apply {
            val battery = getAsJsonObject("battery")
            val data = Commands.run("dumpsys", "battery")
            for (key in listOf("temperature", "voltage", "status", "health")) {
                Regex("""(?m)^\s*$key:\s*(-?\d+)""")
                    .find(data)
                    ?.groupValues
                    ?.get(1)
                    ?.toIntOrNull()
                    ?.let { battery.addProperty(key, it) }
            }
            try {
                val cpu =
                    File(
                        "/proc/stat",
                    ).bufferedReader().use { it.readLine() }.trim().split(Regex("""\s+""")).drop(1).take(8).map { it.toLong() }
                if (cpu.size >= 5) add("cpu", obj("totalTicks" to cpu.sum(), "idleTicks" to cpu[3] + cpu[4]))
            } catch (e: java.io.IOException) {
                addProperty("cpuUnavailable", true)
            }
        }

    private fun activities() = Commands.run("dumpsys", "activity", "activities")

    private fun tasks() = SystemPolicy.splitTasks(activities())

    private fun installed() = SystemPolicy.inputMethods(Commands.run("ime", "list", "-a", "-s"))

    private fun methods() =
        obj(
            "installed" to installed(),
            "enabled" to SystemPolicy.inputMethods(Commands.run("ime", "list", "-s")),
            "selected" to get("secure.default_input_method"),
            "visible" to SystemPolicy.visibleIme(Commands.run("dumpsys", "input_method")),
        )

    private fun prop(key: String) = Commands.run("getprop", key)

    private fun get(key: String) =
        Commands.run("settings", "get", key.substringBefore('.'), key.substringAfter('.')).takeIf { it != "null" }

    private fun change(
        key: String,
        value: String?,
    ) {
        val namespace = key.substringBefore('.')
        val field = key.substringAfter('.')
        if (value == null) {
            Commands.run(
                "settings",
                "delete",
                namespace,
                field,
            )
        } else {
            Commands.run("settings", "put", namespace, field, value)
        }
        if (get(key) != value) throw Rejection("SETTING_NOT_APPLIED")
    }

    private fun volume(
        p: JsonObject,
        set: Boolean = false,
    ): JsonObject {
        val stream = p.text("stream", "music")
        val index = requireNotNull(streams[stream])
        val command = (if (sdk >= 30) listOf("cmd", "media_session") else listOf("media")) + listOf("volume", "--stream", index.toString())

        fun read(): List<Int> {
            val output = Commands.run(*(command + "--get").toTypedArray())
            val match = Regex("""volume is (\d+) in range \[(\d+)[.][.](\d+)\]""").find(output) ?: throw Rejection("VOLUME_UNAVAILABLE")
            return match.groupValues.drop(1).map { it.toInt() }
        }
        val (current, min, max) = read()
        var value = current
        if (set) {
            val requested = p.int("value", min..max)
            Commands.run(*(command + listOf("--set", requested.toString())).toTypedArray())
            value = read().first()
            if (value != requested) throw Rejection("VOLUME_NOT_APPLIED")
        }
        return obj("stream" to stream, "value" to value, "minimum" to min, "maximum" to max)
    }

    companion object {
        private val streams = mapOf("call" to 0, "system" to 1, "ring" to 2, "music" to 3, "alarm" to 4, "notification" to 5)
        private val reads =
            setOf(
                "device.info",
                "device.sensors",
                "device.sim",
                "device.power",
                "device.displays",
                "device.resources",
                "device.clock",
                "device.rotation",
                "device.setting.get",
                "device.volume",
                "device.windows",
                "ime.list",
            )
        private val panels =
            setOf(
                "SETTINGS",
                "ACCESSIBILITY_SETTINGS",
                "INPUT_METHOD_SETTINGS",
                "DISPLAY_SETTINGS",
                "SOUND_SETTINGS",
                "WIFI_SETTINGS",
                "LOCATION_SOURCE_SETTINGS",
                "DATE_SETTINGS",
                "LOCALE_SETTINGS",
                "NOTIFICATION_SETTINGS",
                "APPLICATION_SETTINGS",
                "BLUETOOTH_SETTINGS",
            )
    }
}

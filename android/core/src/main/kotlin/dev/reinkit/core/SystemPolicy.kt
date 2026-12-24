package dev.reinkit.core

/** Known Android settings only. Keep privileged security, accounts and debugging keys out. */
object SystemPolicy {
    private val flags = setOf("0", "1")
    private val ranges =
        mapOf(
            "system.screen_brightness" to 0..255,
            "system.screen_off_timeout" to 1000..Int.MAX_VALUE,
            "system.user_rotation" to 0..3,
            "secure.display_color_mode" to 0..3,
            "global.stay_on_while_plugged_in" to 0..15,
        )
    private val choices =
        mapOf(
            "system.time_12_24" to setOf("12", "24"),
            "system.accelerometer_rotation" to flags,
            "system.screen_brightness_mode" to flags,
            "global.auto_time" to flags,
            "global.auto_time_zone" to flags,
            "secure.lock_to_app_enabled" to flags,
            "secure.odi_captions_enabled" to flags,
            "system.sound_effects_enabled" to flags,
            "system.haptic_feedback_enabled" to flags,
            "system.show_touches" to flags,
            "system.pointer_location" to flags,
            "system.single_hand_screen_zoom" to flags,
            "secure.float_task_state" to flags,
        )
    private val scales = setOf("global.window_animation_scale", "global.transition_animation_scale", "global.animator_duration_scale")

    fun validate(
        key: String,
        value: String? = null,
        brand: String = "",
    ) {
        if (key in setOf("system.single_hand_screen_zoom", "secure.float_task_state") &&
            brand.lowercase() !in setOf("huawei", "honor")
        ) {
            throw Rejection("ROM_UNSUPPORTED")
        }
        require(key in ranges || key in choices || key in scales || key == "system.font_scale")
        if (value == null) return
        require(value.length <= 16 && value.matches(Regex("[0-9]+([.][0-9]+)?")))
        require(
            when (key) {
                in choices -> value in choices.getValue(key)
                in ranges -> value.toIntOrNull()?.let { it in ranges.getValue(key) } == true
                in scales -> value.toDouble() in 0.0..10.0
                else -> value.toDouble() in 0.5..2.0
            },
        )
    }

    fun romProperty(brand: String) =
        when (brand.lowercase()) {
            "huawei", "honor" -> "ro.build.version.emui"
            "xiaomi", "redmi", "poco" -> "ro.miui.ui.version.name"
            "vivo", "iqoo" -> "ro.vivo.os.version"
            "oppo", "realme", "oneplus" -> "ro.build.version.oplusrom"
            else -> null
        }

    fun inputMethods(output: String) =
        output
            .lineSequence()
            .map { it.trim() }
            .filter {
                it.matches(Regex("[A-Za-z0-9_.]+/[A-Za-z0-9_.$]+"))
            }.distinct()
            .toList()

    fun visibleIme(output: String) =
        Regex("""(?:mInputShown|isInputShown)=(true|false)""")
            .find(output)
            ?.groupValues
            ?.get(1)
            ?.toBoolean()

    data class WindowTask(
        val id: Int,
        val mode: String,
    )

    private val taskId = Regex("""(?:Task\{[^#]*#|Stack #|taskId=)([0-9]+)\b""")
    private val windowMode = Regex("""\bmode=(multi-window|freeform|split-screen(?:-primary|-secondary)?|pinned)\b""")
    private val inactive = Regex("""\b(?:visible=false|isVisible=false|sz=0|type=undefined)\b""")

    // Android 12 keeps empty split-stage containers even while the only app is fullscreen.
    fun windowTasks(output: String) =
        output
            .lineSequence()
            .mapNotNull { line ->
                if (inactive.containsMatchIn(line)) return@mapNotNull null
                val mode =
                    windowMode.find(line)?.groupValues?.get(1)
                        ?: if ("hwMultiwindow-freeform" in line) "freeform" else return@mapNotNull null
                val id =
                    taskId
                        .find(line)
                        ?.groupValues
                        ?.get(1)
                        ?.toIntOrNull() ?: return@mapNotNull null
                WindowTask(id, mode)
            }.distinctBy { it.id }
            .take(64)
            .toList()

    fun splitTasks(output: String) = windowTasks(output).map { it.id }
}

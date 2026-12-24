package dev.reinkit.shell.input

import dev.reinkit.core.EditorFocus
import dev.reinkit.core.Rejection
import dev.reinkit.shell.system.Commands

internal object KeyboardFocus {
    fun current(): String {
        val editor =
            try {
                EditorFocus.read(Commands.run("dumpsys", "input_method", timeoutMs = 1200))
            } catch (_: Exception) {
                throw Rejection("EDITOR_UNAVAILABLE")
            }
        return editor ?: throw Rejection("NO_FOCUSED_EDITOR")
    }
}

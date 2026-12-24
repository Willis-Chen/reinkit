package dev.reinkit.shell.input

import android.content.ClipData
import dev.reinkit.core.Rejection
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class ShellClipboardTest {
    private interface Overloaded {
        fun getPrimaryClip(
            pkg: String,
            user: Int,
            attribution: String?,
        ): ClipData?

        fun getPrimaryClip(
            pkg: String,
            unknown: Long,
        ): ClipData?

        fun setPrimaryClip(
            clip: ClipData,
            pkg: String,
            tag: String?,
            user: Int,
            device: Int,
        )

        fun setPrimaryClip(
            clip: ClipData,
            pkg: String,
            user: Int,
        )
    }

    private interface Unknown {
        fun setPrimaryClip(
            pkg: String,
            user: Int,
        )
    }

    @Test
    fun selectOnlyKnownSignaturesBeforeDispatch() {
        val type = Overloaded::class.java
        assertEquals(3, clipboardMethod(type, "getPrimaryClip").parameterCount)
        assertEquals(3, clipboardMethod(type, "setPrimaryClip").parameterCount)
        assertFailsWith<Rejection> { clipboardMethod(Unknown::class.java, "setPrimaryClip") }
    }
}

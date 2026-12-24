package dev.reinkit.shell.video

import dev.reinkit.core.VideoProfile
import java.nio.ByteBuffer
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class VideoCodecTest {
    @Test
    fun boundIdleTailOnlyForTheAffectedEmulatorEncoder() {
        val low = VideoProfile.presets.getValue("low")
        assertEquals(66_667L, repeatAfterUs(26, "ranchu", low))
        assertEquals(1_000_000L, repeatAfterUs(27, "ranchu", low))
        assertEquals(1_000_000L, repeatAfterUs(26, "device", low))
        assertEquals(1_000_000L, repeatAfterUs(26, "ranchu", low.copy(codec = "hvc1")))
        assertEquals(1_000_000L, repeatAfterUs(26, "ranchu", low.copy(fps = 30)))
    }

    @Test
    fun codecRangeIgnoresStalePositionAndExcludesPadding() {
        val buffer = ByteBuffer.wrap(byteArrayOf(0, 1, 2, 3, 4)).asReadOnlyBuffer()
        buffer.position(1)
        assertContentEquals(byteArrayOf(2, 3), buffer.copyAccessUnit(2, 2))
        assertEquals(1, buffer.position())
        assertFailsWith<IllegalArgumentException> { buffer.copyAccessUnit(Int.MAX_VALUE, 2) }
    }
}

package dev.reinkit.core

import com.google.gson.JsonParser
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class VideoProfileTest {
    private fun profile(text: String) = VideoProfile.parse(JsonParser.parseString(text).asJsonObject)

    @Test
    fun limitsAndPresets() {
        val options = profile("""{"quality":"ultra","codec":"hvc1","bitrate":123456,"maxSize":640}""")
        assertEquals(VideoProfile("hvc1", 640, 60, 123456), options)
        assertEquals(360 to 640, options.dimensions(1080, 1920, 2, 2))
        assertEquals(640 to 368, options.dimensions(1920, 1080, 16, 16))
        assertEquals(320 to 178, options.dimensions(321, 179, 2, 2))
        for (bad in listOf(
            """{"fps":0}""",
            """{"fps":30.5}""",
            """{"quality":"auto"}""",
            """{"codec":"jpeg"}""",
            """{"crop":true}""",
            """{"bitrate":"3000000"}""",
        )) {
            assertFailsWith<IllegalArgumentException> { profile(bad) }
        }
    }

    private fun nal(type: Int) = byteArrayOf(0, 0, 0, 1, type.toByte(), 9)

    @Test
    fun avcNeedsParametersForRandomAccess() {
        val avc = VideoAccessUnits(false)
        assertNull(avc.accept(nal(0x65)))
        val metadata = nal(0x67) + nal(0x68)
        assertNull(avc.accept(metadata))
        val idr = checkNotNull(avc.accept(nal(0x65).copyOfRange(1, 6)))
        assertTrue(idr.keyframe)
        assertContentEquals(metadata + nal(0x65), idr.bytes)
        val next = checkNotNull(avc.accept(nal(0x41)))
        assertFalse(next.keyframe)
        assertContentEquals(nal(0x41), next.bytes)
        assertFailsWith<IllegalArgumentException> { avc.accept(byteArrayOf(0, 0, 0, 20)) }
    }

    @Test
    fun hevcIdrCarriesVpsSpsPps() {
        val units = VideoAccessUnits(true)
        val metadata = nal(64) + nal(66) + nal(68)
        assertNull(units.accept(metadata))
        val idr = checkNotNull(units.accept(byteArrayOf(0, 0, 0, 2, 38, 9)))
        assertTrue(idr.keyframe)
        assertContentEquals(metadata + nal(38), idr.bytes)
    }
}

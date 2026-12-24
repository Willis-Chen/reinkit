package dev.reinkit.core

import com.google.gson.JsonParser
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class AudioProfileTest {
    private fun json(s: String) = JsonParser.parseString(s).asJsonObject

    @Test
    fun formatsAndPipeBounds() {
        val defaults = AudioProfile.parse(json("{}"))
        assertContentEquals(byteArrayOf(0x11, 0x88.toByte()), defaults.format().audioSpecificConfig)
        val stereo = AudioProfile.parse(json("""{"sampleRate":44100,"channels":2}"""))
        assertContentEquals(byteArrayOf(0x12, 0x10), stereo.format().audioSpecificConfig)
        val pcm = AudioProfile.parse(json("""{"codec":"pcm_s16le","channels":2}"""))
        assertEquals("audio/raw", pcm.mime)
        assertTrue(pcm.packetBytes + 16 <= 4096)
        assertEquals("", pcm.format().json()["audioSpecificConfig"].asString)
        assertEquals("audio/opus", AudioProfile.parse(json("""{"codec":"opus"}""")).mime)
    }

    @Test
    fun rejectUnsupportedAudioOptions() {
        for (invalid in listOf(
            """{"codec":"vorbis"}""",
            """{"codec":"opus","sampleRate":44100}""",
            """{"channels":1.5}""",
            """{"channels":"2"}""",
            """{"bitrate":0}""",
            """{"sampleRate":96000}""",
            """{"codec":"pcm_s16le","bitrate":96000}""",
            """{"extra":true}""",
        )) {
            assertFailsWith<IllegalArgumentException> { AudioProfile.parse(json(invalid)) }
        }
    }

    @Test
    fun noImplicitBroadeningOfPlaybackScope() {
        assertEquals(-1, AudioProfile.source(json("""{"capability":"audio.microphone"}""")))
        assertEquals(10101, AudioProfile.source(json("""{"capability":"audio.playback","sourceId":"uid:10101"}""")))
        assertEquals(-1, AudioProfile.source(json("""{"capability":"audio.playback","sourceId":"all"}""")))
        for (uid in listOf(0, 1000, 110101, Int.MAX_VALUE)) {
            assertEquals(uid, AudioProfile.source(json("""{"capability":"audio.playback","sourceId":"uid:$uid"}""")))
        }
        for (invalid in listOf(
            """{"capability":"audio.playback"}""",
            """{"capability":"audio.inject"}""",
            """{"capability":"audio.microphone","sourceId":"uid:10101"}""",
            """{"capability":"audio.microphone","sourceId":"all"}""",
            """{"capability":"audio.playback","sourceId":"uid:-1"}""",
            """{"capability":"audio.playback","sourceId":"uid:2147483648"}""",
            """{"capability":"audio.playback","sourceId":""}""",
            """{"capability":"audio.playback","sourceId":"*"}""",
        )) {
            assertFailsWith<IllegalArgumentException> { AudioProfile.source(json(invalid)) }
        }
    }
}

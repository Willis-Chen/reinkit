package dev.reinkit.companion.audio

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class PcmCaptureTest {
    @Test
    fun silentPlaybackKeepsItsLiveRecorderWithoutWeakeningMicTimeout() {
        assertEquals(5L, emptyReadDelay(PLAYBACK, 4000, true))
        assertEquals(20L, emptyReadDelay(PLAYBACK, 60000, true))
        assertNull(emptyReadDelay(PLAYBACK, 4001, false))
        assertEquals(5L, emptyReadDelay(MIC, 4000, true))
        assertNull(emptyReadDelay(MIC, 4001, true))
    }
}

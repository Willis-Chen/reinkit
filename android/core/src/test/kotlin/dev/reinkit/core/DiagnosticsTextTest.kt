package dev.reinkit.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull

class DiagnosticsTextTest {
    @Test fun reportsRemainScopedAndSparse() {
        val line = "  1234  10345 S<  4932  19811  2.8  1-01:01:02 org.test:worker"
        val row = DiagnosticsText.process(line, 10345, "org.test")
        assertEquals(90062L, row?.elapsedSeconds)
        assertEquals(2.8, row?.cpuPercent)
        assertNull(DiagnosticsText.process(line, 10346, "org.test"))
        assertNull(DiagnosticsText.process(line, 10345, "org"))
        assertEquals(mapOf("pssKiB" to 50L), DiagnosticsText.memory(" TOTAL: 50 TOTAL SWAP (KB): 0"))
        assertEquals(50L, DiagnosticsText.memory(" TOTAL PSS: 50 TOTAL RSS: 20")["pssKiB"])
        assertEquals(mapOf("total" to 100L, "janky" to 5L), DiagnosticsText.frames(" Total frames rendered: 100\nJanky frames: 5 (5%)"))
    }

    @Test fun logsMatchScopeAndRedact() {
        val safe = DiagnosticsText.LogFilter(null, "D", false)
        val tag = DiagnosticsText.LogFilter("Test", "I", true)
        val line = "  1700000000.501  230  231 I Test    : message"
        assertEquals(1700000000501, DiagnosticsText.log(line, 230, safe)?.atMs)
        assertNull(DiagnosticsText.log(line, 230, safe)?.message)
        assertNull(DiagnosticsText.log(line, 231, tag))
        assertNull(DiagnosticsText.log(line.replace("Test", "Other"), 230, tag))
        assertNull(DiagnosticsText.log(line.replace(" I ", " D "), 230, tag))
        assertEquals("message", DiagnosticsText.log(line, 230, tag)?.message)
        assertEquals("[redacted]", DiagnosticsText.log(line + " token=example", 230, tag)?.message)
        assertFailsWith<IllegalArgumentException> { DiagnosticsText.LogFilter(null, "D", true) }
        assertFailsWith<IllegalArgumentException> { DiagnosticsText.LogFilter("*:V", "D", false) }
    }
}

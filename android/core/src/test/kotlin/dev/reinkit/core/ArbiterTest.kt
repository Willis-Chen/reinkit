package dev.reinkit.core
import com.google.gson.JsonParser
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ArbiterTest {
    @Test fun orderedWindowNeverReopensRetiredOrUnresolvedWrites() {
        val ledger = ActionLedger(4)
        val input = JsonParser.parseString("""{"action":{"type":"tap"},"observationId":"o"}""").asJsonObject

        fun submit(
            id: String,
            status: String? = "dispatched",
        ) {
            input.addProperty("actionId", id)
            ledger.submit(input) { record -> if (status != null) record.finish(status) }
        }
        submit("legacy")
        submit("rk.seq.1", null)
        submit("rk.seq.2", "unknown")
        for (index in 3..9000) submit("rk.seq.$index")
        assertEquals("ACTION_UNKNOWN", assertFailsWith<Rejection> { ledger.lookup("rk.seq.3") }.reason)
        assertEquals("ACTION_EXPIRED", assertFailsWith<Rejection> { submit("rk.seq.3") }.reason)
        ledger.clearViews()
        assertTrue(ledger.lookup("rk.seq.1").cancelled.get())
        assertFalse(ledger.lookup("legacy").cancelled.get())
        assertFalse(ledger.lookup("rk.seq.9000").cancelled.get())
        for (id in listOf("legacy", "rk.seq.1", "rk.seq.2", "rk.seq.9000")) {
            input.addProperty("actionId", id)
            assertEquals(ledger.lookup(id).current(), ledger.submit(input) { error("replayed") })
        }
        input.addProperty("observationId", "other")
        assertEquals("ACTION_ID_CONFLICT", assertFailsWith<Rejection> { submit("rk.seq.9000") }.reason)
        submit("rk.seq.9001", null)
        assertEquals("ACTION_LIMIT", assertFailsWith<Rejection> { submit("rk.seq.9002") }.reason)
        ledger.lookup("rk.seq.1").finish("cancelled")
        submit("rk.seq.9002")
        assertEquals("ACTION_EXPIRED", assertFailsWith<Rejection> { submit("rk.seq.3") }.reason)
    }

    @Test fun staleEpochCannotReleaseNewWriter() {
        val arbiter = Arbiter()
        val old = arbiter.acquire("a")
        assertEquals(old, arbiter.acquire("a"))
        assertFailsWith<Rejection> { arbiter.acquire("b") }
        arbiter.release("a", old)
        val fresh = arbiter.acquire("a")
        assertFailsWith<Rejection> { arbiter.release("a", old) }
        assertTrue(arbiter.holds("a", fresh))
    }

    @Test fun neverReplayEvenAfterLosingControl() {
        val ledger = ActionLedger(1)
        val input =
            JsonParser
                .parseString(
                    """{"actionId":"1","action":{"type":"typeText","text":"foo"},"observationId":"o"}""",
                ).asJsonObject
        ledger.submit(input) {}
        assertEquals("WAIT_TIMEOUT", ledger.lookup("1").waitFor(0)["code"].asString)
        ledger.clearViews()
        assertTrue(ledger.lookup("1").cancelled.get())
        ledger.lookup("1").finish("unknown")
        input.addProperty("controlEpoch", 2)
        input.add("action", JsonParser.parseString("""{"text":"foo","type":"typeText"}"""))
        assertEquals("unknown", ledger.submit(input) { error("replayed") }["status"].asString)
        input.addProperty("observationId", "other")
        assertEquals("ACTION_ID_CONFLICT", assertFailsWith<Rejection> { ledger.submit(input) {} }.reason)
        input.addProperty("actionId", "2")
        assertEquals("ACTION_LIMIT", assertFailsWith<Rejection> { ledger.submit(input) {} }.reason)
    }

    @Test fun oldObservationsAreInvalid() {
        val ledger = ActionLedger(freshnessMs = 100)
        val view = Viewpoint(Surface("main", 100, 100, 0, 1), 10)
        ledger.remember(view)
        assertEquals(view, ledger.observe(view.id, 110))
        assertFailsWith<Rejection> { ledger.observe(view.id, 111) }
        ledger.clearViews()
        assertFailsWith<Rejection> { ledger.observe(view.id, 100) }
    }
}

package dev.reinkit.core

import com.google.gson.JsonParser
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class GestureTest {
    private val surface = Surface("main", 100, 200, 0, 1)

    private fun step(
        phase: String,
        id: Int = 0,
        x: Int = 0,
        delay: Int = 0,
    ) = """{"phase":"$phase","id":$id,"x":$x,"y":1,"delayMs":$delay}"""

    private fun plan(vararg steps: String) =
        Gesture.plan(JsonParser.parseString(steps.joinToString(",", "[", "]")).asJsonArray, setOf(1), surface)

    @Test fun continuousMotionAcrossActions() {
        assertEquals(listOf(1, 2, 1, 2), plan(step("move", 1), step("down", 2), step("up", 1), step("up", 2)).map { it.id })
    }

    @Test fun invalidTailRejectsWholeGesture() {
        for (last in listOf(step("move"), step("up"), step("down", 1), step("down", 10), step("down", 0, 100))) {
            assertFailsWith<IllegalArgumentException> { plan(step("down"), step("up"), last) }
        }
        assertFailsWith<IllegalArgumentException> { plan(*Array(7) { step("move", 1, 0, 10000) }) }
    }
}

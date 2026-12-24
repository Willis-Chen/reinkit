package dev.reinkit.core

import com.google.gson.JsonArray

/** Validate the entire batch, including contact continuity from the previous action, before DOWN. */
object Gesture {
    data class Step(
        val id: Int,
        val phase: String,
        val x: Int,
        val y: Int,
        val delayMs: Int,
    )

    fun plan(
        input: JsonArray,
        held: Set<Int>,
        surface: Surface,
    ): List<Step> {
        require(input.size() in 1..2048)
        val active = held.toMutableSet()
        var duration = 0
        return input.map { element ->
            require(element.isJsonObject)
            val raw = element.asJsonObject

            fun number(
                key: String,
                range: IntRange,
                default: Int? = null,
            ): Int {
                val v = raw[key] ?: return requireNotNull(default)
                require(v.isJsonPrimitive && v.asJsonPrimitive.isNumber && v.asDouble == v.asInt.toDouble() && v.asInt in range)
                return v.asInt
            }
            val id = number("id", 0..9, 0)
            val phase = requireNotNull(raw["phase"])
            require(phase.isJsonPrimitive && phase.asJsonPrimitive.isString)
            require(
                when (phase.asString) {
                    "down" -> active.add(id)
                    "move" -> id in active
                    "up" -> active.remove(id)
                    else -> false
                },
            )
            val delay = number("delayMs", 0..10000, 0)
            duration += delay
            require(duration <= 60000)
            Step(id, phase.asString, number("x", 0 until surface.width), number("y", 0 until surface.height), delay)
        }
    }
}

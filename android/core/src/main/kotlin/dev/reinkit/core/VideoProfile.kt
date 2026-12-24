package dev.reinkit.core

import com.google.gson.JsonObject
import kotlin.math.min
import kotlin.math.roundToInt

/** All dimensions and rates are explicit upper bounds. Network conditions never change them. */
data class VideoProfile(
    val codec: String,
    val maxSize: Int,
    val fps: Int,
    val bitrate: Int,
) {
    fun dimensions(
        width: Int,
        height: Int,
        alignWidth: Int,
        alignHeight: Int,
    ): Pair<Int, Int> {
        require(width > 0 && height > 0)
        val scale = min(1.0, maxSize.toDouble() / maxOf(width, height))

        fun aligned(
            n: Int,
            unit: Int,
        ): Int {
            require(unit > 0)
            val bound = min(maxSize, n) / unit
            require(bound > 0)
            return (n * scale / unit).roundToInt().coerceIn(1, bound) * unit
        }
        return aligned(width, alignWidth) to aligned(height, alignHeight)
    }

    companion object {
        val presets =
            mapOf(
                "low" to VideoProfile("avc1", 854, 15, 1_000_000),
                "medium" to VideoProfile("avc1", 1280, 30, 4_000_000),
                "high" to VideoProfile("avc1", 1920, 30, 8_000_000),
                "ultra" to VideoProfile("avc1", 2560, 60, 16_000_000),
            )

        fun parse(options: JsonObject): VideoProfile {
            require(options.keySet().all { it in setOf("quality", "maxSize", "fps", "bitrate", "codec") })

            fun text(
                key: String,
                default: String,
            ): String {
                val n = options[key] ?: return default
                require(n.isJsonPrimitive && n.asJsonPrimitive.isString)
                return n.asString
            }

            fun number(
                key: String,
                range: IntRange,
                default: Int,
            ): Int {
                val n = options[key] ?: return default
                require(n.isJsonPrimitive && n.asJsonPrimitive.isNumber)
                val d = n.asDouble
                require(d == d.toInt().toDouble() && d.toInt() in range)
                return d.toInt()
            }
            val base = requireNotNull(presets[text("quality", "medium")])
            val codec = text("codec", base.codec)
            require(codec == "avc1" || codec == "hvc1")
            return VideoProfile(
                codec,
                number("maxSize", 160..8192, base.maxSize),
                number("fps", 1..120, base.fps),
                number("bitrate", 64000..100000000, base.bitrate),
            )
        }
    }
}

/** Store only decoder initialization data, never stale pictures. */
class VideoAccessUnits(
    private val hevc: Boolean,
) {
    private val configuration = mutableMapOf<Int, ByteArray>()
    private val required = if (hevc) 32..34 else 7..8

    private fun type(nal: ByteArray): Int = if (hevc) (nal[4].toInt() ushr 1) and 63 else nal[4].toInt() and 31

    private fun split(bytes: ByteArray): List<ByteArray> {
        fun delimiter(i: Int): Int {
            if (i + 2 >= bytes.size || bytes[i].toInt() != 0 || bytes[i + 1].toInt() != 0) return 0
            if (bytes[i + 2].toInt() == 1) return 3
            if (i + 3 < bytes.size && bytes[i + 2].toInt() == 0 && bytes[i + 3].toInt() == 1) return 4
            return 0
        }
        val result = mutableListOf<ByteArray>()
        var cursor = 0
        val annexB = delimiter(0) > 0
        while (cursor < bytes.size) {
            val start: Int
            if (annexB) {
                start = cursor + delimiter(cursor)
                cursor = start
                while (cursor < bytes.size && delimiter(cursor) == 0) cursor++
            } else {
                require(bytes.size - cursor >= 4)
                val length =
                    java.nio.ByteBuffer
                        .wrap(bytes, cursor, 4)
                        .int
                start = cursor + 4
                require(length in 1..bytes.size - start)
                cursor = start + length
            }
            require(cursor > start)
            val nal = ByteArray(4 + cursor - start)
            nal[3] = 1
            bytes.copyInto(nal, 4, start, cursor)
            result.add(nal)
        }
        return result
    }

    data class UnitData(
        val keyframe: Boolean,
        val bytes: ByteArray,
    )

    fun accept(data: ByteArray): UnitData? {
        require(data.size in 1..Track.VIDEO.maxBytes)
        val payload =
            split(data).filter { nal ->
                val kind = type(nal)
                if (kind in required) configuration[kind] = nal
                kind !in required
            }
        val key = payload.any { if (hevc) type(it) in 19..20 else type(it) == 5 }
        if (payload.none { if (hevc) type(it) in 0..31 else type(it) in 1..5 }) return null
        if (key && required.any { it !in configuration }) return null
        val ordered = if (key) required.map { configuration.getValue(it) } + payload else payload
        val out = ByteArray(ordered.sumOf { it.size }.also { require(it <= Track.VIDEO.maxBytes) })
        var pos = 0
        for (nal in ordered) {
            nal.copyInto(out, pos)
            pos += nal.size
        }
        return UnitData(key, out)
    }
}

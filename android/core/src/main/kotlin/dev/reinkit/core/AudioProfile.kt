package dev.reinkit.core

import com.google.gson.JsonObject

/** One 20 ms little-endian PCM16 packet. Encoder headers are transported outside access units. */
class AudioProfile private constructor(
    val sampleRate: Int,
    val channels: Int,
    val bitrate: Int,
    val codec: String,
) {
    val packetBytes: Int get() = sampleRate / 50 * channels * 2
    val mime: String get() =
        when (codec) {
            "pcm_s16le" -> "audio/raw"
            "opus" -> "audio/opus"
            else -> "audio/mp4a-latm"
        }

    fun format(): TrackFormat.Audio {
        val config =
            if (codec == "mp4a.40.2") {
                val frequency = mapOf(48000 to 3, 44100 to 4, 24000 to 6, 16000 to 8).getValue(sampleRate)
                val bits = (2 shl 11) or (frequency shl 7) or (channels shl 3)
                byteArrayOf((bits ushr 8).toByte(), bits.toByte())
            } else {
                byteArrayOf()
            }
        return TrackFormat.Audio(sampleRate, channels, config, codec)
    }

    companion object {
        // The Binder carries (capability, uid). -1 means no UID filter, never a change of capability.
        fun source(params: JsonObject): Int {
            val capability = params["capability"]?.asString
            if (capability == "audio.microphone") {
                require(!params.has("sourceId"))
                return -1
            }
            require(capability == "audio.playback")
            val source = requireNotNull(params["sourceId"])
            require(source.isJsonPrimitive && source.asJsonPrimitive.isString)
            if (source.asString == "all") return -1
            require(source.asString.matches(Regex("uid:(0|[1-9][0-9]{0,9})")))
            return requireNotNull(source.asString.substring(4).toIntOrNull())
        }

        fun parse(options: JsonObject): AudioProfile {
            require(options.keySet().all { it in setOf("sampleRate", "channels", "codec", "bitrate") })

            fun number(
                key: String,
                default: Int,
            ): Int {
                val value = options[key] ?: return default
                require(value.isJsonPrimitive && value.asJsonPrimitive.isNumber)
                val n = value.asDouble
                require(n == n.toInt().toDouble())
                return n.toInt()
            }
            val codec = options["codec"]?.asString ?: "mp4a.40.2"
            require(codec in setOf("pcm_s16le", "mp4a.40.2", "opus"))
            val rate = number("sampleRate", 48000)
            val channels = number("channels", 1)
            val bitrate = number("bitrate", if (rate < 44100) 48000 else 96000)
            require(rate in setOf(16000, 24000, 44100, 48000) && channels in 1..2 && bitrate in 16000..256000)
            require(codec != "opus" || rate == 48000)
            require(codec != "pcm_s16le" || !options.has("bitrate"))
            return AudioProfile(rate, channels, bitrate, codec)
        }
    }
}

package dev.reinkit.core

import com.google.gson.JsonObject
import java.io.DataInputStream
import java.io.DataOutputStream
import java.nio.ByteBuffer
import java.util.Base64

enum class Track(
    val maxBytes: Int,
) {
    VIDEO(8 * 1024 * 1024),
    AUDIO(64 * 1024),
}

data class EncodedFrame(
    val frameSeq: Long,
    val ptsUs: ULong,
    val keyframe: Boolean,
    val discontinuity: Boolean,
    val data: ByteArray,
)

sealed interface TrackFormat {
    fun json(): JsonObject

    data class Video(
        val width: Int,
        val height: Int,
        val surfaceId: String,
        val geometryVersion: Long,
        val codec: String = "avc1",
    ) : TrackFormat {
        override fun json() =
            JsonObject().apply {
                require(width > 0 && height > 0 && surfaceId.isNotEmpty() && geometryVersion in 0..9_007_199_254_740_991L)
                addProperty("kind", "video")
                require(codec in setOf("avc1", "hvc1"))
                addProperty("codec", codec)
                addProperty("bitstream", "annexb")
                addProperty("width", width)
                addProperty("height", height)
                addProperty("surfaceId", surfaceId)
                addProperty("geometryVersion", geometryVersion)
            }
    }

    data class Audio(
        val sampleRate: Int,
        val channels: Int,
        val audioSpecificConfig: ByteArray,
        val codec: String = "mp4a.40.2",
    ) : TrackFormat {
        override fun json() =
            JsonObject().apply {
                require(sampleRate > 0 && channels > 0)
                require(codec in setOf("mp4a.40.2", "pcm_s16le", "opus"))
                require(audioSpecificConfig.size in (if (codec == "mp4a.40.2") 1..768 else 0..768))
                addProperty("kind", "audio")
                addProperty("codec", codec)
                addProperty("sampleRate", sampleRate)
                addProperty("channels", channels)
                addProperty("audioSpecificConfig", Base64.getEncoder().encodeToString(audioSpecificConfig))
            }
    }
}

object Media {
    const val HEADER_BYTES = 14

    fun header(
        streamId: String,
        clockDomain: String,
        format: TrackFormat,
    ) = JsonObject().apply {
        require(streamId.isNotEmpty() && clockDomain.isNotEmpty())
        addProperty("streamId", streamId)
        addProperty("clockDomain", clockDomain)
        add("format", format.json())
    }

    fun encode(
        track: Track,
        frame: EncodedFrame,
    ): ByteArray {
        require(frame.data.size in 1..track.maxBytes && frame.frameSeq in 1..0xffffffffL)
        require(!frame.keyframe || track == Track.VIDEO)
        val flags = (if (frame.keyframe) 1 else 0) or (if (frame.discontinuity) 2 else 0)
        return ByteBuffer
            .allocate(HEADER_BYTES + frame.data.size)
            .put(1)
            .put(flags.toByte())
            .putInt(frame.frameSeq.toInt())
            .putLong(frame.ptsUs.toLong())
            .put(frame.data)
            .array()
    }

    fun decode(
        track: Track,
        bytes: ByteArray,
    ): EncodedFrame {
        require(bytes.size - HEADER_BYTES in 1..track.maxBytes)
        val buf = ByteBuffer.wrap(bytes)
        require(buf.get().toInt() == 1)
        val flags = buf.get().toInt()
        require(flags in 0..3 && (track == Track.VIDEO || flags and 1 == 0))
        val seq = buf.int.toLong() and 0xffffffffL
        require(seq != 0L)
        return EncodedFrame(seq, buf.long.toULong(), flags and 1 != 0, flags and 2 != 0, bytes.copyOfRange(HEADER_BYTES, bytes.size))
    }

    // Local FD only. WS already has message boundaries.
    fun writeRecord(
        out: DataOutputStream,
        bytes: ByteArray,
        limit: Int,
    ) {
        require(bytes.size in 1..limit)
        out.writeInt(bytes.size)
        out.write(bytes)
    }

    fun readRecord(
        input: DataInputStream,
        limit: Int,
    ): ByteArray {
        val size = input.readInt()
        require(size in 1..limit)
        return ByteArray(size).also { input.readFully(it) }
    }
}

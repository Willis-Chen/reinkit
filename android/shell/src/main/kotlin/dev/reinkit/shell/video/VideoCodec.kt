package dev.reinkit.shell.video

import android.media.MediaCodec
import android.os.Bundle
import android.view.Surface
import java.io.Closeable
import java.nio.ByteBuffer

internal data class CodedPicture(
    val pts: Long,
    val data: ByteArray,
)

internal interface VideoCodec : Closeable {
    val surface: Surface

    fun start() = Unit

    fun pull(): CodedPicture?

    fun keyframe()

    fun bitrate(value: Int)
}

// Some vendor codecs return a view with a stale position. BufferInfo owns the valid range.
internal fun ByteBuffer.copyAccessUnit(
    offset: Int,
    size: Int,
): ByteArray {
    require(offset >= 0 && size >= 0 && offset <= capacity() - size)
    val view = duplicate()
    view.limit(offset + size)
    view.position(offset)
    return ByteArray(size).also { view.get(it) }
}

internal class AndroidEncoder(
    private val codec: MediaCodec,
) : VideoCodec {
    override val surface = codec.createInputSurface()
    private val info = MediaCodec.BufferInfo()

    override fun start() = codec.start()

    override fun pull(): CodedPicture? {
        val index = codec.dequeueOutputBuffer(info, 50000L)
        if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
            val metadata = codec.outputFormat
            val config = java.io.ByteArrayOutputStream()
            for (i in 0..2) {
                val csd = metadata.getByteBuffer("csd-$i") ?: continue
                if (csd.hasRemaining()) config.write(ByteArray(csd.remaining()).also { csd.get(it) })
            }
            return CodedPicture(0L, config.toByteArray())
        }
        if (index < 0) return null
        return try {
            val buf = checkNotNull(codec.getOutputBuffer(index))
            check(info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM == 0)
            CodedPicture(info.presentationTimeUs, buf.copyAccessUnit(info.offset, info.size))
        } finally {
            codec.releaseOutputBuffer(index, false)
        }
    }

    override fun keyframe() = codec.setParameters(Bundle().apply { putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0) })

    override fun bitrate(value: Int) = codec.setParameters(Bundle().apply { putInt(MediaCodec.PARAMETER_KEY_VIDEO_BITRATE, value) })

    override fun close() {
        try {
            surface.release()
        } finally {
            codec.release()
        }
    }
}

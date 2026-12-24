package dev.reinkit.shell.video

import android.graphics.PixelFormat
import android.media.ImageReader
import dev.reinkit.core.VideoProfile
import org.jcodec.codecs.h264.H264Encoder
import org.jcodec.codecs.h264.encode.H264FixedRateControl
import org.jcodec.common.model.ColorSpace
import org.jcodec.common.model.Picture
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.atomic.AtomicBoolean

/**
 * The API 29 ARM64 emulator's Codec2 software encoders reject surface buffers
 * with BAD_VALUE and emit solid black from YUV input. Keep raw buffers local.
 */
internal class EmulatorAvc(
    private val width: Int,
    private val height: Int,
    private val profile: VideoProfile,
) : VideoCodec {
    private val pixels = Picture.create(width, height, ColorSpace.YUV420J)
    private val out = ByteBuffer.allocate(width * height * 3)
    private val force = AtomicBoolean(true)
    private val rate = H264FixedRateControl(bitsPerBlock(profile.bitrate))
    private val encoder =
        H264Encoder(rate).apply {
            motionSearchRange = 2
            keyInterval = profile.fps
        }
    private val reader = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 3)
    override val surface get() = reader.surface
    private var last = 0L

    @Volatile private var targetBitrate = profile.bitrate

    private fun bitsPerBlock(bitrate: Int) = maxOf(1, bitrate / profile.fps / ((width / 16) * (height / 16)))

    override fun pull(): CodedPicture? {
        val now = System.nanoTime()
        if (now - last < 1_000_000_000 / profile.fps) {
            Thread.sleep(5)
            return null
        }
        val image = reader.acquireLatestImage()
        if (image == null && (last == 0L || (!force.get() && now - last < 1_000_000_000L))) {
            Thread.sleep(5)
            return null
        }
        image?.use {
            val plane = it.planes[0]
            val data = plane.buffer.order(ByteOrder.LITTLE_ENDIAN)
            val (y, u, v) = pixels.data
            var uv = 0
            for (row in 0 until height) {
                for (col in 0 until width) {
                    val color = data.getInt(row * plane.rowStride + col * plane.pixelStride)
                    val r = color and 255
                    val g = (color ushr 8) and 255
                    val b = (color ushr 16) and 255
                    // H.264 studio range stored in JCodec's signed sample representation.
                    y[row * width + col] = (-112 + ((66 * r + 129 * g + 25 * b + 128) shr 8)).toByte()
                    if ((row or col) and 1 == 0) {
                        u[uv] = ((-38 * r - 74 * g + 112 * b + 128) shr 8).toByte()
                        v[uv] = ((112 * r - 94 * g - 18 * b + 128) shr 8).toByte()
                        uv++
                    }
                }
            }
        }
        rate.setRate(bitsPerBlock(targetBitrate))
        out.clear()
        val data = if (force.getAndSet(false)) encoder.encodeIDRFrame(pixels, out) else encoder.encodeFrame(pixels, out).data
        last = now
        return CodedPicture(now / 1000L, ByteArray(data.remaining()).also { data.get(it) })
    }

    override fun keyframe() {
        force.set(true)
    }

    override fun bitrate(value: Int) {
        targetBitrate = value
    }

    override fun close() {
        reader.close()
        pixels.data.forEach { it.fill(0) }
    }

    companion object {
        const val MAX_SIZE = 640
    }
}

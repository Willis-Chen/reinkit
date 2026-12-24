package dev.reinkit.shell.audio

import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.os.ParcelFileDescriptor
import dev.reinkit.core.AudioProfile
import dev.reinkit.core.EncodedFrame
import dev.reinkit.shell.media.Producer
import java.io.DataInputStream
import java.io.EOFException
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

/** Shell only receives framed PCM from the authorized app. It never opens an audio input. */
internal class AudioProducer(
    private val pipe: ParcelFileDescriptor,
    private val spec: AudioProfile,
    private val begin: () -> Unit,
    private val release: () -> Unit,
) : Producer {
    override val format = spec.format()
    private val closed = AtomicBoolean()
    private val started = AtomicBoolean()

    override fun close() {
        if (closed.compareAndSet(false, true)) {
            try {
                pipe.close()
            } finally {
                release()
            }
        }
    }

    override fun start(
        frame: (EncodedFrame) -> Unit,
        ended: (String) -> Unit,
    ) {
        check(!closed.get() && started.compareAndSet(false, true))
        thread(name = "reinkit-audio-reader") {
            val reason =
                try {
                    read(frame)
                    "audio_stopped"
                } catch (_: EOFException) {
                    "audio_source_ended"
                } catch (error: Exception) {
                    "audio_${error.javaClass.simpleName}"
                }
            if (!closed.get()) {
                close()
                ended(reason)
            }
        }
    }

    private fun read(frame: (EncodedFrame) -> Unit) {
        val encoder = if (spec.codec == "pcm_s16le") null else MediaCodec.createEncoderByType(spec.mime)
        try {
            if (encoder != null) {
                val format = MediaFormat.createAudioFormat(spec.mime, spec.sampleRate, spec.channels)
                format.setInteger(MediaFormat.KEY_BIT_RATE, spec.bitrate)
                if (spec.codec == "mp4a.40.2") {
                    format.setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC)
                }
                encoder.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
                encoder.start()
            }
            begin()
            val input = DataInputStream(ParcelFileDescriptor.AutoCloseInputStream(pipe))
            var previous = 0L
            var outputSequence = 0L
            var lost = false
            val info = MediaCodec.BufferInfo()
            while (!closed.get()) {
                val packet = input.readLong()
                val pts = input.readLong()
                val data = ByteArray(spec.packetBytes)
                input.readFully(data)
                require(packet > previous && pts >= 0)
                if (packet != previous + 1) lost = true
                previous = packet
                if (encoder == null) {
                    frame(EncodedFrame(packet, pts.toULong(), false, lost, data))
                    lost = false
                    continue
                }
                val index = encoder.dequeueInputBuffer(20000)
                if (index >= 0) {
                    checkNotNull(encoder.getInputBuffer(index)).put(data)
                    encoder.queueInputBuffer(index, 0, data.size, pts, 0)
                } else {
                    lost = true
                }
                while (!closed.get()) {
                    val out = encoder.dequeueOutputBuffer(info, 0)
                    if (out == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) continue
                    if (out < 0) break
                    try {
                        if (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG != 0 || info.size <= 0) continue
                        val buffer = checkNotNull(encoder.getOutputBuffer(out))
                        val payload = ByteArray(info.size)
                        buffer.position(info.offset)
                        buffer.get(payload)
                        frame(EncodedFrame(++outputSequence, info.presentationTimeUs.toULong(), false, lost, payload))
                        lost = false
                    } finally {
                        encoder.releaseOutputBuffer(out, false)
                    }
                }
            }
        } finally {
            encoder?.release()
        }
    }
}

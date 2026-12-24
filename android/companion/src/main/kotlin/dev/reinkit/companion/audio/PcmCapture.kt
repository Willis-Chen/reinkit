package dev.reinkit.companion.audio

import android.Manifest
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioPlaybackCaptureConfiguration
import android.media.AudioRecord
import android.media.AudioTimestamp
import android.media.MediaRecorder
import android.os.Build
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.system.Os
import android.system.OsConstants
import android.system.StructPollfd
import org.json.JSONObject
import java.nio.ByteBuffer
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread
import kotlin.math.abs

// Non-blocking playback capture may produce no packets while the source is paused.
// Keep the same authorized recorder. No retry or substitution on capture failure.
internal fun emptyReadDelay(
    capability: String,
    idleMs: Long,
    recording: Boolean,
): Long? =
    when {
        !recording -> null
        idleMs <= 4000 -> 5L
        capability == PLAYBACK -> 20L
        else -> null
    }

internal class PcmCapture(
    val handle: String,
    private val request: AudioGrant,
    private val service: CaptureService,
    private val rate: Int,
    private val channels: Int,
    private val output: ParcelFileDescriptor,
) {
    private val active = AtomicBoolean(true)

    @Volatile private var createdAt = SystemClock.elapsedRealtime()

    @Volatile private var last = 0L

    @Volatile private var packets = 0L

    @Volatile private var dropped = 0L

    @Volatile private var signal = 0L

    @Volatile private var peak = 0

    @Volatile private var route = -1

    @Volatile private var timestampSource = "estimated"

    fun health(): JSONObject {
        val now = SystemClock.elapsedRealtime()
        val phase =
            when {
                last == 0L -> "starting"
                now - last > 1000 -> "stalled"
                now - maxOf(createdAt, signal) > 1000 -> "silent"
                else -> "capturing"
            }
        return JSONObject()
            .put("phase", phase)
            .put("peak", peak)
            .put("packets", packets)
            .put("dropped", dropped)
            .put("routeId", route)
            .put("timestampSource", timestampSource)
            .put("sampleRate", rate)
            .put("channels", channels)
    }

    var started = false
        private set

    fun stop() {
        active.set(false)
        if (!started) output.close()
    }

    fun start() {
        check(!started && active.get())
        createdAt = SystemClock.elapsedRealtime()
        started = true
        thread(name = "reinkit-audio-in") {
            try {
                val reason =
                    try {
                        val recorder = createRecorder()
                        try {
                            pump(recorder)
                        } finally {
                            recorder.release()
                        }
                    } catch (e: Exception) {
                        "capture_${e.javaClass.simpleName}"
                    }
                // Publish the cause before EOF lets Shell close this handle as "stopped".
                request.end(reason)
            } finally {
                try {
                    output.close()
                } catch (e: java.io.IOException) {
                    android.util.Log.w("ReinKitAudio", "Pipe cleanup failed: ${e.javaClass.simpleName}")
                }
            }
        }
    }

    private fun createRecorder(): AudioRecord {
        check(service.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED)
        val mask = if (channels == 1) AudioFormat.CHANNEL_IN_MONO else AudioFormat.CHANNEL_IN_STEREO
        val min = AudioRecord.getMinBufferSize(rate, mask, AudioFormat.ENCODING_PCM_16BIT)
        require(min > 0)
        val format =
            AudioFormat
                .Builder()
                .setChannelMask(mask)
                .setSampleRate(rate)
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .build()
        val builder = AudioRecord.Builder().setAudioFormat(format).setBufferSizeInBytes(maxOf(min * 2, rate / 5 * channels))
        if (request.capability == PLAYBACK && Build.VERSION.SDK_INT >= 29) {
            val config =
                AudioPlaybackCaptureConfiguration
                    .Builder(checkNotNull(service.projection))
                    .apply { if (request.uid != -1) addMatchingUid(request.uid) }
                    .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
                    .addMatchingUsage(AudioAttributes.USAGE_GAME)
                    .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
                    .build()
            builder.setAudioPlaybackCaptureConfig(config)
        } else {
            check(request.capability == MIC)
            builder.setAudioSource(MediaRecorder.AudioSource.MIC)
        }
        return builder.build()
    }

    // A 20 ms packet with its 16-byte header fits PIPE_BUF at 48 kHz stereo.
    // With one writer, POLLOUT guarantees room for a whole packet, including on API 26.
    private fun pump(recorder: AudioRecord): String {
        if (!active.get()) return "closed"
        recorder.startRecording()
        check(recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING)
        val packet = ByteArray(16 + rate / 50 * channels * 2)
        val header = ByteBuffer.wrap(packet)
        val poll =
            StructPollfd().apply {
                fd = output.fileDescriptor
                events = OsConstants.POLLOUT.toShort()
            }
        var offset = 16
        var blocked = 0
        val stamp = AudioTimestamp()
        var previousUs = 0L
        while (active.get()) {
            val count = recorder.read(packet, offset, packet.size - offset, AudioRecord.READ_NON_BLOCKING)
            if (count < 0) return "read_error"
            if (count == 0) {
                val idleMs = SystemClock.elapsedRealtime() - maxOf(createdAt, last)
                val delay =
                    emptyReadDelay(
                        request.capability,
                        idleMs,
                        recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING,
                    ) ?: return "read_timeout"
                Thread.sleep(delay)
                continue
            }
            offset += count
            if (offset < packet.size) continue
            offset = 16
            last = SystemClock.elapsedRealtime()
            if (packets % 50L == 0L) route = recorder.routedDevice?.id ?: -1
            var level = 0
            for (i in 16 until packet.size step 2) {
                val value = (packet[i].toInt() and 255) or (packet[i + 1].toInt() shl 8)
                level = maxOf(level, abs(value))
            }
            peak = level
            if (peak > 0) signal = last
            val nowUs = System.nanoTime() / 1000
            val firstFrame = packets * (rate / 50)
            // An audio frame is one sample per channel. Project the hardware timestamp onto
            // the first frame of this packet; an unavailable or stale timestamp is not a clock.
            val measured =
                if (recorder.getTimestamp(stamp, AudioTimestamp.TIMEBASE_MONOTONIC) == AudioRecord.SUCCESS) {
                    stamp.nanoTime / 1000 + (firstFrame - stamp.framePosition) * 1000000 / rate
                } else {
                    0L
                }
            val usable = measured > previousUs && measured in (nowUs - 1000000)..nowUs
            timestampSource = if (usable) "audioRecord" else "estimated"
            val pts = if (usable) measured else maxOf(previousUs + 1, nowUs - 20000)
            previousUs = pts
            packets++
            header.putLong(0, packets).putLong(8, pts)
            if (Os.poll(arrayOf(poll), 0) == 0) {
                dropped++
                if (++blocked >= 50) return "slow_reader"
                continue
            }
            if ((poll.revents.toInt() and OsConstants.POLLOUT) == 0) return "pipe_closed"
            if (Os.write(output.fileDescriptor, packet, 0, packet.size) != packet.size) return "pipe_error"
            blocked = 0
        }
        return "closed"
    }
}

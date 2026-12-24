package dev.reinkit.companion.audio

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import android.os.Binder
import android.os.IBinder
import android.os.ParcelFileDescriptor
import dev.reinkit.ipc.Bootstrap
import dev.reinkit.ipc.IAudioBridge
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

internal class AudioBridge(
    context: Context,
    private val owner: IBinder,
    private val current: () -> Boolean,
) : IAudioBridge.Stub() {
    private val app = context.applicationContext

    private fun verify() {
        if (Binder.getCallingUid() != Bootstrap.SHELL_UID || !current()) throw SecurityException("Stale audio peer")
    }

    override fun prepare(
        capability: String,
        uid: Int,
    ): String {
        verify()
        return AudioGrant.request(capability, uid, owner)
    }

    override fun status(): String {
        verify()
        return AudioGrant.status().toString()
    }

    override fun routes(): String {
        verify()
        val identity = Binder.clearCallingIdentity()
        try {
            val manager = checkNotNull(app.getSystemService(AudioManager::class.java))
            val devices = JSONArray()
            for (device in manager.getDevices(AudioManager.GET_DEVICES_INPUTS or AudioManager.GET_DEVICES_OUTPUTS)) {
                devices.put(
                    JSONObject()
                        .put("id", device.id)
                        .put("type", device.type)
                        .put("input", device.isSource)
                        .put("output", device.isSink),
                )
            }
            return JSONObject().put("devices", devices).put("microphoneMute", manager.isMicrophoneMute).toString()
        } finally {
            Binder.restoreCallingIdentity(identity)
        }
    }

    override fun open(
        handle: String,
        capability: String,
        uid: Int,
        sampleRate: Int,
        channels: Int,
        output: ParcelFileDescriptor,
    ) {
        try {
            verify()
            require(sampleRate in listOf(16000, 24000, 44100, 48000) && channels in 1..2 && handle.isNotEmpty())
            AudioGrant.open(owner, handle, capability, uid, sampleRate, channels, output)
        } catch (error: Exception) {
            output.close()
            throw error
        }
    }

    override fun start(handle: String) {
        verify()
        AudioGrant.start(owner, handle)
    }

    override fun close(handle: String) {
        verify()
        AudioGrant.stop(owner, handle)
    }

    override fun play(
        pcm: ByteArray,
        sampleRate: Int,
        channels: Int,
    ) {
        verify()
        require(sampleRate in 8000..48000 && channels in 1..2)
        require(pcm.size in 2..262144 && pcm.size % (channels * 2) == 0)
        check(playing.compareAndSet(false, true)) { "Playback busy" }
        thread(name = "reinkit-pcm-out") {
            try {
                val format =
                    AudioFormat
                        .Builder()
                        .setChannelMask(if (channels == 1) AudioFormat.CHANNEL_OUT_MONO else AudioFormat.CHANNEL_OUT_STEREO)
                        .setSampleRate(sampleRate)
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .build()
                val track =
                    AudioTrack
                        .Builder()
                        .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).build())
                        .setAudioFormat(format)
                        .setBufferSizeInBytes(pcm.size)
                        .setTransferMode(AudioTrack.MODE_STATIC)
                        .build()
                try {
                    check(track.write(pcm, 0, pcm.size) == pcm.size)
                    track.play()
                    val end = android.os.SystemClock.elapsedRealtime() + 1000L + pcm.size * 500L / sampleRate / channels
                    while (current() &&
                        owner.isBinderAlive &&
                        track.playbackHeadPosition < pcm.size / 2 / channels &&
                        android.os.SystemClock.elapsedRealtime() < end
                    ) {
                        Thread.sleep(20)
                    }
                } finally {
                    track.release()
                }
            } catch (e: RuntimeException) {
                android.util.Log.w("ReinKitAudio", "Playback failed: ${e.javaClass.simpleName}")
            } finally {
                pcm.fill(0)
                playing.set(false)
            }
        }
    }

    companion object {
        private val playing = AtomicBoolean()
    }
}

package dev.reinkit.shell.audio

import android.media.MediaCodecList
import android.os.Build
import android.os.ParcelFileDescriptor
import android.util.Log
import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import dev.reinkit.core.AudioProfile
import dev.reinkit.ipc.Bootstrap
import dev.reinkit.ipc.IAppCapabilities
import dev.reinkit.ipc.IAudioBridge
import dev.reinkit.shell.media.Producer
import dev.reinkit.shell.system.Commands
import java.util.Base64
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.ExecutionException
import java.util.concurrent.SynchronousQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

internal class AudioSource(
    private val peer: () -> IAppCapabilities?,
) {
    // A frozen app must not hold up unrelated control and video work.
    private val rpc = ThreadPoolExecutor(0, 3, 10, TimeUnit.SECONDS, SynchronousQueue())

    private fun <T> bounded(
        timeout: Long = 1500,
        call: () -> T,
    ): T {
        val job = rpc.submit(Callable { call() })
        try {
            return job.get(timeout, TimeUnit.MILLISECONDS)
        } catch (error: TimeoutException) {
            job.cancel(true)
            throw IllegalStateException("Audio peer timeout", error)
        } catch (error: ExecutionException) {
            throw IllegalStateException("Audio peer rejected request", error.cause)
        }
    }

    private val codecs by lazy {
        val types =
            MediaCodecList(MediaCodecList.REGULAR_CODECS)
                .codecInfos
                .filter { it.isEncoder }
                .flatMap { it.supportedTypes.asList() }
        buildList {
            add("pcm_s16le")
            if ("audio/mp4a-latm" in types) add("mp4a.40.2")
            if ("audio/opus" in types) add("opus")
        }
    }

    fun capabilities(): JsonObject {
        val app = peer()
        val states =
            if (app == null) {
                null
            } else {
                try {
                    bounded(200) { JsonParser.parseString(app.audio().status()).asJsonObject }
                } catch (e: RuntimeException) {
                    Log.w("ReinKitAudio", "Status failed: ${e.javaClass.simpleName}")
                    null
                }
            }
        val result = states ?: JsonObject()
        for (name in listOf("audio.playback", "audio.microphone")) {
            if (!result.has(name)) {
                result.add(
                    name,
                    JsonObject().apply {
                        val unsupported = name == "audio.playback" && Build.VERSION.SDK_INT < 29
                        addProperty("state", if (unsupported) "unsupported" else "unavailable")
                        addProperty("reason", if (unsupported) "api_below_29" else "companion_unavailable")
                    },
                )
            }
            val status = result.getAsJsonObject(name)
            val constraints = status.getAsJsonObject("constraints") ?: JsonObject()
            constraints.add("codecs", JsonArray().apply { codecs.forEach { add(it) } })
            status.add("constraints", constraints)
        }
        result.add(
            "audio.inject",
            JsonObject().apply {
                addProperty("state", "unsupported")
                addProperty("reason", "no_public_mic_injection")
            },
        )
        result.add("audio.output", JsonObject().apply { addProperty("state", if (states == null) "unavailable" else "ready") })
        return result
    }

    fun open(params: JsonObject): Producer {
        val uid = AudioProfile.source(params)
        val spec = AudioProfile.parse(params.getAsJsonObject("options") ?: JsonObject())
        require(spec.codec in codecs)
        val app = checkNotNull(peer())
        val bridge = bounded { app.audio() }
        val handle = UUID.randomUUID().toString()
        val (input, output) = ParcelFileDescriptor.createPipe()
        try {
            output.use {
                bounded { bridge.open(handle, params["capability"].asString, uid, spec.sampleRate, spec.channels, it) }
            }
            return AudioProducer(input, spec, { bounded { bridge.start(handle) } }) {
                try {
                    bounded(500) { bridge.close(handle) }
                } catch (error: RuntimeException) {
                    Log.w("ReinKitAudio", "Close failed: ${error.javaClass.simpleName}")
                }
            }
        } catch (error: Exception) {
            input.close()
            throw error
        }
    }

    fun invoke(
        method: String,
        params: JsonObject,
    ): JsonObject {
        if (method == "audio.status") return capabilities()
        val app = checkNotNull(peer())
        val audio = bounded { app.audio() }
        when (method) {
            "audio.routes" -> {
                return bounded { JsonParser.parseString(audio.routes()).asJsonObject }
            }

            "audio.consent" -> {
                consent(audio, params)
            }

            "audio.stop" -> {
                val source = params["capability"].asString
                require(source in listOf("audio.playback", "audio.microphone"))
                bounded { audio.close(source) }
            }

            "audio.play" -> {
                val data = Base64.getDecoder().decode(params["pcm"].asString)
                require(data.size in 2..262144)
                bounded { audio.play(data, params["sampleRate"].asInt, params["channels"].asInt) }
            }

            else -> {
                throw UnsupportedOperationException()
            }
        }
        return JsonObject().apply { addProperty("accepted", true) }
    }

    private fun consent(
        audio: IAudioBridge,
        params: JsonObject,
    ) {
        val uid = AudioProfile.source(params)
        val name = params["capability"].asString
        val id = bounded { audio.prepare(name, uid) }
        require(UUID.fromString(id).toString() == id)
        try {
            val output =
                Commands.run(
                    "am",
                    "start",
                    "--user",
                    "0",
                    "-n",
                    "${Bootstrap.PACKAGE}/.audio.AudioConsentActivity",
                    "--es",
                    "request",
                    id,
                    timeoutMs = 4000,
                )
            check(output.contains("Starting: Intent") && !output.contains("Error:"))
        } catch (failure: Exception) {
            bounded { audio.close(name) }
            throw failure
        }
    }
}

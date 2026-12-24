package dev.reinkit.shell.video

import android.content.Context
import android.graphics.Point
import android.graphics.Rect
import android.hardware.display.DisplayManager
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.media.MediaFormat
import android.os.Build
import android.util.Log
import android.view.Display
import com.google.gson.JsonArray
import com.google.gson.JsonObject
import dev.reinkit.core.EncodedFrame
import dev.reinkit.core.TrackFormat
import dev.reinkit.core.VideoAccessUnits
import dev.reinkit.core.VideoProfile
import dev.reinkit.shell.media.Producer
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

private val codecs = mapOf("avc1" to MediaFormat.MIMETYPE_VIDEO_AVC, "hvc1" to MediaFormat.MIMETYPE_VIDEO_HEVC)

// On the API 26 emulator the last change before an idle screen can miss the
// rate limiter and wait for the next repeat. Bound that wait to one frame.
internal fun repeatAfterUs(
    sdk: Int,
    hardware: String,
    profile: VideoProfile,
): Long =
    if (sdk == 26 && hardware == "ranchu" && profile.codec == "avc1" && profile.fps == 15) {
        (1_000_000L + profile.fps - 1) / profile.fps
    } else {
        1_000_000L
    }

internal class VideoSource(
    context: Context,
) {
    private val manager = checkNotNull(context.getSystemService(DisplayManager::class.java))
    private val active = ConcurrentHashMap.newKeySet<Encoder>()
    private val emulatorFallback by lazy {
        Build.VERSION.SDK_INT == 29 &&
            Build.HARDWARE == "ranchu" &&
            Build.SUPPORTED_ABIS.firstOrNull() == "arm64-v8a" &&
            available["avc1"]?.firstOrNull()?.first == "c2.android.avc.encoder"
    }
    private val available by lazy {
        val list = MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos.filter { it.isEncoder }
        codecs.mapValues { (_, mime) ->
            list.mapNotNull { info ->
                try {
                    val type = info.supportedTypes.firstOrNull { it.equals(mime, ignoreCase = true) } ?: return@mapNotNull null
                    val caps = info.getCapabilitiesForType(type)
                    if (MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface !in caps.colorFormats) return@mapNotNull null
                    caps.videoCapabilities?.let { info.name to it }
                } catch (e: RuntimeException) {
                    Log.w("ReinKitVideo", "Skipping invalid ${info.name} capabilities: ${e.javaClass.simpleName}")
                    null
                }
            }
        }
    }

    fun capabilities() =
        JsonObject().apply {
            val names = if (emulatorFallback) setOf("avc1") else available.filterValues { it.isNotEmpty() }.keys
            addProperty("state", if (names.isEmpty()) "unsupported" else "ready")
            add(
                "constraints",
                JsonObject().apply {
                    if (emulatorFallback) {
                        addProperty("encoder", "software-avc")
                        addProperty("maxSize", EmulatorAvc.MAX_SIZE)
                    }
                    add("codecs", JsonArray().apply { names.forEach { add(it) } })
                    add("quality", JsonArray().apply { VideoProfile.presets.keys.forEach { add(it) } })
                    add("encoders", JsonArray().apply { active.forEach { add(it.health()) } })
                },
            )
        }

    @Suppress("DEPRECATION")
    fun open(
        params: JsonObject,
        geometryVersion: Long,
    ): Producer {
        val profile = VideoProfile.parse(params.getAsJsonObject("options") ?: JsonObject())
        val target = params["surfaceId"].asString
        val id =
            if (target == "main") {
                Display.DEFAULT_DISPLAY
            } else {
                require(target.startsWith("display:"))
                target.substringAfter(':').toInt().also { require(it >= 0) }
            }
        val display = requireNotNull(manager.getDisplay(id))
        require(display.isValid && display.name != "ReinKitMirror")
        val size = Point().apply { display.getRealSize(this) }
        val source = Rect(0, 0, size.x, size.y)
        if (emulatorFallback) {
            if (profile.codec != "avc1") throw UnsupportedOperationException("VIDEO_CODEC_UNAVAILABLE")
            val (w, h) = profile.copy(maxSize = minOf(profile.maxSize, EmulatorAvc.MAX_SIZE)).dimensions(size.x, size.y, 16, 16)
            val format = TrackFormat.Video(w, h, target, geometryVersion, profile.codec)
            return Encoder(format, EmulatorAvc(w, h, profile), display, source, profile) { active.remove(it) }.also { active.add(it) }
        }
        val mime = codecs.getValue(profile.codec)
        var failure: Exception? = null
        for ((name, caps) in available.getValue(profile.codec)) {
            val format: TrackFormat.Video
            val codec: MediaCodec
            try {
                val scale = minOf(1.0, caps.supportedWidths.upper.toDouble() / size.x, caps.supportedHeights.upper.toDouble() / size.y)
                val maxEdge = minOf(profile.maxSize, (maxOf(size.x, size.y) * scale).toInt())
                val (w, h) =
                    profile
                        .copy(
                            maxSize = maxEdge,
                        ).dimensions(size.x, size.y, maxOf(2, caps.widthAlignment), maxOf(2, caps.heightAlignment))
                if (!caps.areSizeAndRateSupported(w, h, profile.fps.toDouble()) || !caps.bitrateRange.contains(profile.bitrate)) continue
                format = TrackFormat.Video(w, h, target, geometryVersion, profile.codec)
                codec = MediaCodec.createByCodecName(name)
            } catch (e: Exception) {
                failure = e
                continue
            }
            try {
                codec.configure(mediaFormat(mime, format.width, format.height, profile), null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
                return Encoder(format, AndroidEncoder(codec), display, source, profile) { active.remove(it) }.also { active.add(it) }
            } catch (e: Exception) {
                codec.release()
                failure = e
            }
        }
        throw UnsupportedOperationException("VIDEO_CONFIGURATION_UNAVAILABLE", failure)
    }

    private fun mediaFormat(
        mime: String,
        w: Int,
        h: Int,
        profile: VideoProfile,
    ): MediaFormat =
        MediaFormat.createVideoFormat(mime, w, h).apply {
            setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
            setInteger(MediaFormat.KEY_BIT_RATE, profile.bitrate)
            setInteger(MediaFormat.KEY_FRAME_RATE, profile.fps)
            setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1)
            // OS versions before Q support the same Surface input rate key on selected codecs.
            setFloat("max-fps-to-encoder", profile.fps.toFloat())
            setLong(MediaFormat.KEY_REPEAT_PREVIOUS_FRAME_AFTER, repeatAfterUs(Build.VERSION.SDK_INT, Build.HARDWARE, profile))
            if (Build.VERSION.SDK_INT >= 29) setInteger(MediaFormat.KEY_MAX_B_FRAMES, 0)
        }
}

private class Encoder(
    override val format: TrackFormat.Video,
    private val codec: VideoCodec,
    private val display: Display,
    private val source: Rect,
    private val profile: VideoProfile,
    private val onClose: (Encoder) -> Unit,
) : Producer {
    private val closing = AtomicBoolean()
    private var worker: Thread? = null
    private var started = 0L

    @Volatile private var first = 0L

    @Volatile private var last = 0L

    @Volatile private var count = 0L

    @Volatile private var sentBytes = 0L

    @Volatile private var bitrate = profile.bitrate

    fun health() =
        JsonObject().apply {
            val duration = (System.nanoTime() - first).coerceAtLeast(1) * 1e-9
            addProperty("surfaceId", format.surfaceId)
            addProperty("codec", profile.codec)
            addProperty("frames", count)
            addProperty("targetBitrate", bitrate)
            if (first != 0L) {
                addProperty("firstFrameMs", (first - started) / 1_000_000)
                addProperty("averageFps", (count - 1).coerceAtLeast(0) / duration)
                addProperty("averageBitrate", (sentBytes * 8 / duration).toLong())
                addProperty("lastFrameAgeMs", (System.nanoTime() - last) / 1_000_000)
            }
        }

    @Synchronized
    override fun start(
        frame: (EncodedFrame) -> Unit,
        ended: (String) -> Unit,
    ) {
        check(!closing.get() && worker == null)
        started = System.nanoTime()
        worker =
            thread(name = "reinkit-video", start = false) {
                var reason = "VIDEO_ENDED"
                try {
                    codec.start()
                    val output = Rect(0, 0, format.width, format.height)
                    DisplayMirror.attach(display, source, output, codec.surface).use {
                        reason = drain(frame)
                    }
                } catch (e: Exception) {
                    Log.w("ReinKitVideo", "Capture failed", e)
                    reason = "VIDEO_ENCODER_FAILED"
                } finally {
                    val notify = !closing.getAndSet(true)
                    release()
                    if (notify) ended(reason)
                }
            }.also { it.start() }
    }

    private fun drain(frame: (EncodedFrame) -> Unit): String {
        val units = VideoAccessUnits(format.codec == "hvc1")
        var offset: Long? = null
        var previous = 0L
        while (!closing.get()) {
            if (first == 0L && System.nanoTime() - started > 8_000_000_000L) return "VIDEO_FIRST_FRAME_TIMEOUT"
            val packet = codec.pull() ?: continue
            val data = packet.data
            if (data.isEmpty()) continue
            val unit = units.accept(data) ?: continue
            if (count == 0L && !unit.keyframe) continue
            val now = System.nanoTime()
            if (count == 0L) {
                val difference = now / 1000 - packet.pts
                offset = if (kotlin.math.abs(difference) > 5_000_000) difference else 0
                first = now
            }
            previous = maxOf(previous + 1, packet.pts + checkNotNull(offset))
            last = now
            count++
            sentBytes += unit.bytes.size
            frame(EncodedFrame(count, previous.toULong(), unit.keyframe, false, unit.bytes))
        }
        return "VIDEO_STOPPED"
    }

    @Synchronized
    override fun keyframe() {
        if (worker == null || closing.get() || first == 0L) return
        codec.keyframe()
    }

    @Synchronized
    override fun configure(options: JsonObject) {
        require(options.keySet() == setOf("bitrate"))
        val next = VideoProfile.parse(options).bitrate
        check(worker != null && !closing.get())
        codec.bitrate(next)
        bitrate = next
    }

    override fun close() {
        val pending =
            synchronized(this) {
                if (!closing.getAndSet(true) && worker == null) release()
                worker
            }
        if (pending !== Thread.currentThread()) pending?.join(1000)
    }

    @Synchronized
    private fun release() {
        try {
            codec.close()
        } catch (e: Exception) {
            Log.w("ReinKitVideo", "Encoder release failed", e)
        } finally {
            onClose(this)
        }
    }
}

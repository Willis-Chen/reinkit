package dev.reinkit.shell.media

import android.os.SystemClock
import android.util.Log
import com.google.gson.JsonObject
import dev.reinkit.core.EncodedFrame
import dev.reinkit.core.Media
import dev.reinkit.core.Rejection
import dev.reinkit.core.Surface
import dev.reinkit.core.Track
import dev.reinkit.core.TrackFormat
import dev.reinkit.platform.obj
import dev.reinkit.platform.text
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

internal interface Sink {
    fun send(text: String): Boolean

    fun offer(bytes: ByteArray): Boolean

    fun end()
}

internal class MediaHub(
    private val create: (JsonObject, Surface?) -> Producer,
) {
    private val sources = mutableMapOf<String, Source>()
    private val subscriptions = ConcurrentHashMap<String, Subscription>()
    private val cleanup = Executors.newSingleThreadExecutor()
    private val timer = Executors.newSingleThreadScheduledExecutor()

    private inner class Source(
        val producer: Producer,
        val options: JsonObject,
    ) {
        val readers = ConcurrentHashMap.newKeySet<Subscription>()
        val started = AtomicBoolean()
        val frames = AtomicLong()
        val bytes = AtomicLong()

        @Volatile var last = 0L

        fun start() {
            if (!started.compareAndSet(false, true)) {
                producer.keyframe()
                return
            }
            producer.start({ frame ->
                val track = if (producer.format is TrackFormat.Video) Track.VIDEO else Track.AUDIO
                val packet = Media.encode(track, frame)
                frames.incrementAndGet()
                bytes.addAndGet(packet.size.toLong())
                last = SystemClock.elapsedRealtime()
                readers.forEach { it.accept(frame, packet) }
            }, { reason -> readers.forEach { it.stop(reason) } })
        }
    }

    private inner class Subscription(
        val owner: String,
        val source: Source,
        val surface: Surface?,
        val event: (String, JsonObject) -> Unit,
        val seen: (String, Long, Surface) -> Unit,
    ) {
        val id = UUID.randomUUID().toString()
        val header = Media.header(id, "monotonic", source.producer.format)
        val ticket = UUID.randomUUID().toString()
        val expires = SystemClock.elapsedRealtime() + 5000

        @Volatile var sink: Sink? = null
        val closed = AtomicBoolean()
        var recovering = surface != null
        var dropped = 0L

        fun accept(
            frame: EncodedFrame,
            bytes: ByteArray,
        ) {
            val consumer = sink ?: return
            if (closed.get() || (recovering && !frame.keyframe)) return
            if (!consumer.offer(bytes)) {
                dropped++
                recovering = surface != null
                if (dropped % 30 == 1L &&
                    recovering
                ) {
                    cleanup.execute { runCatching { source.producer.keyframe() }.onFailure { stop("ENCODER_FAILED") } }
                }
                return
            }
            recovering = false
            if (surface != null) seen(id, frame.frameSeq, surface)
        }

        fun stop(reason: String) {
            if (!closed.compareAndSet(false, true)) return
            subscriptions.remove(id)
            synchronized(this) {
                sink?.end()
                sink = null
            }
            cleanup.execute {
                synchronized(this@MediaHub) {
                    source.readers.remove(this)
                    if (source.readers.isEmpty()) {
                        sources.values.remove(source)
                        try {
                            source.producer.close()
                        } catch (
                            e: Exception,
                        ) {
                            Log.w("ReinKitMedia", "Producer cleanup failed: ${e.javaClass.simpleName}")
                        }
                    }
                }
                event("media.ended", obj("streamId" to id, "reason" to reason))
            }
        }
    }

    @Synchronized fun open(
        owner: String,
        p: JsonObject,
        surface: Surface?,
        negotiated: Set<String>,
        event: (String, JsonObject) -> Unit,
        seen: (String, Long, Surface) -> Unit,
    ): JsonObject {
        if (subscriptions.size >= 16) throw Rejection("MEDIA_BUSY")
        val capability = p.text("capability")
        val options = p.getAsJsonObject("options") ?: JsonObject()
        val codec = options.text("codec", if (surface != null) "avc1" else "mp4a.40.2")
        if (formats[codec] !in negotiated) throw Rejection("FORMAT_UNAVAILABLE")
        val key = capability + "/" + (surface?.let { "${it.id}/${it.version}" } ?: p.text("sourceId", ""))
        val source = sources.getOrPut(key) { Source(create(p, surface), options.deepCopy()) }
        if (source.options != options) throw Rejection("MEDIA_BUSY")
        val sub = Subscription(owner, source, surface, event, seen)
        source.readers.add(sub)
        subscriptions[sub.id] = sub
        timer.schedule({ synchronized(sub) { if (sub.sink == null) sub.stop("TICKET_EXPIRED") } }, 5, TimeUnit.SECONDS)
        return sub.header.deepCopy().apply {
            addProperty("token", sub.ticket)
            addProperty("expiresInMs", 5000)
        }
    }

    fun claim(
        token: String,
        sink: Sink,
    ): (() -> Unit)? {
        val sub = subscriptions.values.firstOrNull { it.ticket == token } ?: return null
        synchronized(sub) {
            if (sub.closed.get() || sub.sink != null || SystemClock.elapsedRealtime() >= sub.expires) return null
            if (!sink.send(sub.header.toString())) return null
            sub.sink = sink
        }
        cleanup.execute {
            try {
                if (!sub.closed.get()) sub.source.start()
            } catch (e: Exception) {
                Log.w("ReinKitMedia", "Start failed: ${e.javaClass.simpleName}")
                sub.stop("START_FAILED")
            }
        }
        return { sub.stop("DISCONNECTED") }
    }

    fun expired(owner: String) {
        subscriptions.values.filter { it.owner == owner }.forEach { it.stop("LEASE_ENDED") }
    }

    fun changed(id: String) {
        subscriptions.values.filter { it.surface?.id == id }.forEach { it.stop("GEOMETRY_CHANGED") }
    }

    fun health(owner: String) =
        subscriptions.values.filter { it.owner == owner }.map {
            obj(
                "streamId" to it.id,
                "frames" to it.source.frames.get(),
                "bytes" to it.source.bytes.get(),
                "lastFrameMs" to it.source.last,
                "dropped" to it.dropped,
            )
        }

    fun control(
        owner: String,
        method: String,
        p: JsonObject,
    ): JsonObject {
        val sub = subscriptions[p.text("streamId")]?.takeIf { it.owner == owner }
        if (method == "media.close") {
            sub?.stop("CLOSED")
        } else {
            val source = sub?.source ?: throw Rejection("STREAM_UNKNOWN")
            if (method == "media.requestKeyframe") {
                if (sub.surface == null) throw Rejection("NOT_VIDEO")
                source.producer.keyframe()
            } else {
                synchronized(this) {
                    if (source.readers.size != 1) throw Rejection("MEDIA_SHARED")
                    val options = p.getAsJsonObject("options")
                    source.producer.configure(options)
                    options.entrySet().forEach { source.options.add(it.key, it.value) }
                }
            }
        }
        return obj("ok" to true)
    }

    companion object {
        val formats =
            mapOf(
                "avc1" to "video/avc",
                "hvc1" to "video/hevc",
                "mp4a.40.2" to "audio/mp4a-latm",
                "pcm_s16le" to "audio/raw",
                "opus" to "audio/opus",
            )
    }
}

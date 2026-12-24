package dev.reinkit.shell.media

import com.google.gson.JsonObject
import dev.reinkit.core.EncodedFrame
import dev.reinkit.core.TrackFormat
import java.io.Closeable

/** One negotiated encoder shared by compatible consumers. Never block its frame callback. */
internal interface Producer : Closeable {
    val format: TrackFormat

    fun start(
        frame: (EncodedFrame) -> Unit,
        ended: (String) -> Unit,
    )

    fun keyframe() = Unit

    fun configure(options: JsonObject): Unit = throw UnsupportedOperationException()
}

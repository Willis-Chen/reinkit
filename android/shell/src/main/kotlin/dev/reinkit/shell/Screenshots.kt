package dev.reinkit.shell

import android.graphics.Bitmap
import android.os.SystemClock
import com.google.gson.JsonObject
import dev.reinkit.core.Control
import dev.reinkit.core.Rejection
import dev.reinkit.core.Surface
import dev.reinkit.platform.obj
import java.io.ByteArrayOutputStream
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

// A single pending image per lease. A second read cannot claim or replay the ticket.
// All slot access is under Sessions.gate. Bitmap work runs on a separate request worker.
internal class Screenshot(
    val bytes: ByteArray,
) {
    val id = UUID.randomUUID().toString()
    val expires = SystemClock.elapsedRealtime() + 5000
    private var ticket: String? = null

    fun open(blobId: String): JsonObject {
        val remaining = expires - SystemClock.elapsedRealtime()
        if (remaining <= 0 || blobId != id || ticket != null) throw Rejection("BLOB_UNAVAILABLE")
        val token = UUID.randomUUID().toString()
        ticket = token
        return obj(
            "blobId" to id,
            "mimeType" to "image/png",
            "length" to bytes.size,
            "transport" to "ws",
            "expiresInMs" to remaining,
            "token" to token,
        )
    }

    fun accepts(
        path: String,
        token: String,
    ) = path == Control.BLOB_PATH + id && token == ticket && expires > SystemClock.elapsedRealtime()
}

internal class Screenshots(
    private val read: () -> Bitmap?,
) {
    private val busy = AtomicBoolean()

    fun capture(
        surface: Surface,
        budget: Long,
    ): Screenshot {
        if (surface.id != "main") throw Rejection("UNSUPPORTED_DISPLAY")
        if (!busy.compareAndSet(false, true)) throw Rejection("SNAPSHOT_BUSY")
        try {
            val bitmap = read() ?: throw Rejection("SNAPSHOT_UNAVAILABLE")
            try {
                if (bitmap.width != surface.width || bitmap.height != surface.height) throw Rejection("GEOMETRY_CHANGED")
                val output = LimitedPng(budget.coerceAtMost(8L * 1024 * 1024).toInt())
                if (!bitmap.compress(Bitmap.CompressFormat.PNG, 100, output)) throw Rejection("SNAPSHOT_UNAVAILABLE")
                return Screenshot(output.toByteArray())
            } finally {
                bitmap.recycle()
            }
        } finally {
            busy.set(false)
        }
    }
}

private class LimitedPng(
    private val limit: Int,
) : ByteArrayOutputStream() {
    override fun write(
        b: ByteArray,
        off: Int,
        len: Int,
    ) {
        if (len > limit - count) throw Rejection("IMAGE_TOO_LARGE")
        super.write(b, off, len)
    }

    override fun write(b: Int) {
        if (count >= limit) throw Rejection("IMAGE_TOO_LARGE")
        super.write(b)
    }
}

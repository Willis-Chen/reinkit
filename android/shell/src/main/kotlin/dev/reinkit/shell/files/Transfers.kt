package dev.reinkit.shell.files

import android.util.Base64
import com.google.gson.JsonObject
import dev.reinkit.core.FilePolicy
import dev.reinkit.core.Rejection
import dev.reinkit.platform.bool
import dev.reinkit.platform.int
import dev.reinkit.platform.obj
import dev.reinkit.platform.text
import java.io.File
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.URI
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlin.concurrent.thread

private enum class Kind { PUSH, PULL, URL }

private class Transfer(
    val owner: String,
    val kind: Kind,
    val destination: File,
    val file: File,
    val expected: String?,
    val replace: Boolean,
    val size: Long,
) {
    val id = UUID.randomUUID().toString()
    val checksum = MessageDigest.getInstance("SHA-256")
    val modified = file.lastModified()
    val path = destination.relativeTo(root()).path
    var offset = 0L
    var lastEvent = 0L
    var state = "active"
    var error: String? = null
    var sha256: String? = null

    @Volatile var cancelled = false

    fun info() =
        obj(
            "transferId" to id,
            "kind" to kind.name.lowercase(),
            "path" to path,
            "expected" to expected,
            "size" to size,
            "offset" to offset,
            "state" to state,
            "reason" to error,
            "sha256" to sha256,
        )

    fun cleanup() {
        cancelled = true
        if (kind != Kind.PULL) file.delete()
    }
}

/** No open descriptors between calls. Track state is scoped to a live session. */
internal class Transfers(
    private val emit: (String, JsonObject) -> Unit,
) {
    private val active = ConcurrentHashMap<String, Transfer>()

    fun close(id: String) {
        active.values.filter { it.owner == id }.forEach { t ->
            if (active.remove(t.id, t)) t.cleanup()
        }
    }

    fun invoke(
        id: String,
        name: String,
        p: JsonObject,
        write: () -> Unit,
    ): JsonObject {
        when (name) {
            "files.push.open" -> return open(id, p, Kind.PUSH, write)
            "files.pull.open" -> return open(id, p, Kind.PULL, write)
            "files.push.url" -> return open(id, p, Kind.URL, write)
        }
        val t = active[p.text("transferId")]?.takeIf { it.owner == id } ?: throw Rejection("TRANSFER_NOT_FOUND")
        synchronized(t) {
            checkActive(t)
            when (name) {
                "files.status" -> {
                    return t.info()
                }

                "files.cancel", "files.pull.close" -> {
                    require(name == "files.cancel" || t.kind == Kind.PULL)
                    t.state = if (name == "files.cancel") "cancelled" else "closed"
                    remove(t)
                }

                "files.push.chunk" -> {
                    require(t.kind == Kind.PUSH)
                    if (p.byteCount("offset") != t.offset) throw Rejection("OFFSET_MISMATCH")
                    val data = p.text("data")
                    require(data.length <= 4 * ((FilePolicy.CHUNK + 2) / 3))
                    val bytes = Base64.decode(data, Base64.NO_WRAP)
                    write()
                    append(t, bytes, bytes.size)
                }

                "files.pull.chunk" -> {
                    return read(t, p)
                }

                "files.push.commit" -> {
                    commit(t, write)
                }

                else -> {
                    throw Rejection("UNSUPPORTED_OPERATION")
                }
            }
            changed(t)
            return t.info()
        }
    }

    @Synchronized
    private fun open(
        id: String,
        p: JsonObject,
        kind: Kind,
        write: () -> Unit,
    ): JsonObject {
        if (active.size >= 32 || active.values.count { it.owner == id } >= 8) throw Rejection("TRANSFER_LIMIT")
        val target = workspace(p.text("path"))
        val replace = p.bool("replace", false)
        val t =
            if (kind == Kind.PULL) {
                require(target.isFile && target.length() <= FilePolicy.MAX_SIZE)
                Transfer(id, kind, target, target, null, false, target.length())
            } else {
                val size = p.byteCount("size")
                val hash = FilePolicy.sha256(p.text("sha256"))
                if (target.exists() && (!replace || !target.isFile)) throw Rejection("FILE_EXISTS")
                if (active.values.any { it.destination == target && it.kind != Kind.PULL }) throw Rejection("TRANSFER_BUSY")
                write()
                val temp = staging()
                Transfer(id, kind, target, temp, hash, replace, size)
            }
        active[t.id] = t
        try {
            if (kind != Kind.PULL) write()
            if (kind == Kind.URL) {
                val uri = URI.create(p.text("url"))
                require(uri.host != null && uri.userInfo == null && uri.fragment == null)
                require(uri.scheme == "https" || (uri.scheme == "http" && uri.host == "127.0.0.1"))
                thread(isDaemon = true, name = "reinkit-url") { download(t, uri, write) }
            }
            return synchronized(t) { t.info() }
        } catch (e: Exception) {
            remove(t)
            throw e
        }
    }

    private fun download(
        t: Transfer,
        uri: URI,
        write: () -> Unit,
    ) {
        try {
            val conn = uri.toURL().openConnection() as HttpURLConnection
            try {
                conn.connectTimeout = 10000
                conn.readTimeout = 10000
                conn.instanceFollowRedirects = false
                conn.setRequestProperty("Accept-Encoding", "identity")
                if (conn.responseCode != 200 || conn.contentLengthLong.let { it >= 0 && it != t.size }) {
                    throw Rejection("URL_RESPONSE_INVALID")
                }
                conn.inputStream.use { source ->
                    val bytes = ByteArray(FilePolicy.CHUNK)
                    while (true) {
                        val n = source.read(bytes)
                        if (n < 0) break
                        synchronized(t) {
                            checkActive(t)
                            write()
                            append(t, bytes, n)
                            changed(t)
                        }
                    }
                }
            } finally {
                conn.disconnect()
            }
            synchronized(t) {
                checkActive(t)
                if (t.offset != t.size) throw Rejection("INCOMPLETE_TRANSFER")
                t.state = "ready"
                changed(t)
            }
        } catch (e: Exception) {
            synchronized(t) {
                if (t.cancelled) return
                t.error = (e as? Rejection)?.reason ?: "URL_FETCH_FAILED"
                t.state = "failed"
                t.file.delete()
                changed(t)
            }
        }
    }

    private fun append(
        t: Transfer,
        bytes: ByteArray,
        n: Int,
    ) {
        FilePolicy.chunk(t.size, t.offset, n)
        RandomAccessFile(t.file, "rw").use {
            try {
                checkActive(t)
                it.seek(t.offset)
                it.write(bytes, 0, n)
            } finally {
                if (t.cancelled) t.file.delete()
            }
        }
        t.checksum.update(bytes, 0, n)
        t.offset += n
    }

    private fun read(
        t: Transfer,
        p: JsonObject,
    ): JsonObject {
        require(t.kind == Kind.PULL)
        val start = p.byteCount("offset")
        val n = minOf(p.int("length", 1..FilePolicy.CHUNK, FilePolicy.CHUNK).toLong(), t.size - start).toInt()
        FilePolicy.chunk(t.size, start, n)
        verifyPath(t.file)
        if (t.file.length() != t.size || t.file.lastModified() != t.modified) throw Rejection("FILE_CHANGED")
        val bytes = ByteArray(n)
        RandomAccessFile(t.file, "r").use {
            it.seek(start)
            it.readFully(bytes)
        }
        t.offset = start + n
        changed(t)
        return t.info().apply { addProperty("data", Base64.encodeToString(bytes, Base64.NO_WRAP)) }
    }

    private fun commit(
        t: Transfer,
        write: () -> Unit,
    ) {
        require(t.kind == Kind.PUSH || (t.kind == Kind.URL && t.state == "ready"))
        if (t.offset != t.size) throw Rejection("INCOMPLETE_TRANSFER")
        val actual = t.sha256 ?: t.checksum.hex().also { t.sha256 = it }
        if (actual != t.expected || t.file.length() != t.size) {
            remove(t)
            throw Rejection("HASH_MISMATCH")
        }
        verifyPath(t.destination)
        write()
        Files.createDirectories(t.destination.parentFile!!.toPath())
        write()
        checkActive(t)
        val source = t.file.toPath()
        val target = t.destination.toPath()
        if (t.replace) Files.move(source, target, StandardCopyOption.ATOMIC_MOVE) else Files.move(source, target)
        t.state = "committed"
        remove(t)
    }

    private fun checkActive(t: Transfer) {
        if (t.cancelled || active[t.id] !== t) throw Rejection("TRANSFER_NOT_FOUND")
    }

    private fun remove(t: Transfer) {
        active.remove(t.id)
        t.cleanup()
    }

    private fun changed(t: Transfer) {
        val now = System.nanoTime()
        if (t.state == "active" && t.offset < t.size && now - t.lastEvent < 100_000_000L) return
        t.lastEvent = now
        emit(t.owner, t.info())
    }
}

// Called under runtime.lock before accepting any requests. Never traverse the user workspace.
internal fun cleanupStaging(home: File) {
    fun remove(
        dir: File,
        pattern: Regex,
    ) {
        if (Files.isSymbolicLink(dir.toPath())) return
        for (file in dir.listFiles().orEmpty()) {
            if (!pattern.matches(file.name) || !Files.isRegularFile(file.toPath(), java.nio.file.LinkOption.NOFOLLOW_LINKS)) continue
            if (!file.delete()) android.util.Log.w("ReinKitFiles", "Could not remove abandoned staging file")
        }
    }
    verifyPath(home)
    remove(home, Regex("""install--?[0-9]+\.apk"""))
    remove(File(home, "incoming"), Regex("""transfer--?[0-9]+\.part"""))
}

internal fun staging(): File {
    val dir = File("/data/local/tmp/reinkit/incoming")
    verifyPath(dir)
    Files.createDirectories(dir.toPath())
    return File.createTempFile("transfer-", ".part", dir)
}

private fun JsonObject.byteCount(key: String): Long {
    val v = requireNotNull(get(key))
    require(v.isJsonPrimitive && v.asJsonPrimitive.isNumber)
    return v.asString.toLong().also { require(it in 0..FilePolicy.MAX_SIZE) }
}

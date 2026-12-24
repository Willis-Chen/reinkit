package dev.reinkit.shell.files

import com.google.gson.JsonObject
import dev.reinkit.core.FilePolicy
import dev.reinkit.core.Rejection
import dev.reinkit.platform.bool
import dev.reinkit.platform.int
import dev.reinkit.platform.obj
import dev.reinkit.platform.text
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.security.MessageDigest

internal class FileOps(
    emit: (String, JsonObject) -> Unit,
) {
    private val transfers = Transfers(emit)

    fun close(sessionId: String) = transfers.close(sessionId)

    fun invoke(
        sessionId: String,
        name: String,
        p: JsonObject,
        write: () -> Unit,
    ): JsonObject {
        try {
            return when (name) {
                "files.push.open", "files.push.chunk", "files.push.commit", "files.push.url",
                "files.pull.open", "files.pull.chunk", "files.pull.close", "files.status", "files.cancel",
                -> {
                    transfers.invoke(sessionId, name, p, write)
                }

                "files.import", "files.scan", "files.debug.push", "files.debug.pull" -> {
                    adapters(name, p, write)
                }

                else -> {
                    local(name, p, write)
                }
            }
        } catch (e: IOException) {
            throw Rejection("FILE_IO_FAILED")
        } catch (e: SecurityException) {
            throw Rejection("FILE_ACCESS_DENIED")
        }
    }

    private fun local(
        name: String,
        p: JsonObject,
        write: () -> Unit,
    ): JsonObject {
        val directory = name == "files.list"
        val path = p.text("path", if (directory) "" else null)
        val target = if (directory && path.isEmpty()) root() else workspace(path)
        when (name) {
            "files.exists" -> {
                return obj("exists" to target.exists())
            }

            "files.stat" -> {
                return stat(target)
            }

            "files.hash" -> {
                return digest(target)
            }

            "files.list" -> {
                val offset = p.int("offset", 0..100_000, 0)
                val limit = p.int("limit", 1..256, 128)
                val entries =
                    if (target == root() && !target.exists()) {
                        emptyList()
                    } else {
                        (target.listFiles() ?: throw Rejection("NOT_DIRECTORY")).sortedBy { it.name }
                    }
                require(entries.size <= 100_000)
                val page = entries.drop(offset).take(limit)
                return obj("entries" to page.map { stat(it) }, "nextOffset" to (offset + page.size).takeIf { it < entries.size })
            }
        }
        write()
        when (name) {
            "files.mkdir" -> {
                Files.createDirectories(target.toPath())
            }

            "files.copy", "files.move" -> {
                val dest = workspace(p.text("to"))
                require(!dest.toPath().startsWith(target.toPath()) && !dest.exists())
                val tree = tree(target, p.bool("recursive", false))
                write()
                Files.createDirectories(dest.parentFile!!.toPath())
                if (name == "files.move") {
                    Files.move(target.toPath(), dest.toPath())
                } else {
                    // Publish the complete tree once. Never roll back by deleting an externally supplied path.
                    val staging = Files.createTempDirectory(dest.parentFile!!.toPath(), ".copy-")
                    val temp = staging.resolve("payload")
                    try {
                        for (source in tree) {
                            write()
                            Files.copy(source.toPath(), temp.resolve(target.toPath().relativize(source.toPath())))
                        }
                        write()
                        Files.move(temp, dest.toPath())
                    } finally {
                        staging.toFile().deleteRecursively()
                    }
                }
            }

            "files.delete" -> {
                for (file in tree(target, p.bool("recursive", false)).asReversed()) {
                    write()
                    Files.delete(file.toPath())
                }
            }

            else -> {
                throw Rejection("UNSUPPORTED_OPERATION")
            }
        }
        return obj("ok" to true)
    }

    private fun tree(
        file: File,
        recursive: Boolean,
    ): List<File> {
        if (file.isDirectory && !recursive) throw Rejection("RECURSIVE_REQUIRED")
        val entries = mutableListOf<File>()

        fun visit(item: File) {
            require(entries.size < 10000)
            workspace(item.relativeTo(root()).path)
            stat(item)
            entries.add(item)
            if (item.isDirectory) (item.listFiles() ?: throw Rejection("NOT_DIRECTORY")).forEach { visit(it) }
        }
        visit(file)
        return entries
    }
}

internal fun root() = File("/data/local/tmp/reinkit/files").also { verifyPath(it) }

internal fun workspace(path: String) = File(root(), FilePolicy.path(path)).also { verifyPath(it) }

internal fun verifyPath(file: File) {
    var f: File? = file
    while (f != null) {
        if (Files.isSymbolicLink(f.toPath())) throw Rejection("INVALID_PATH")
        f = f.parentFile
    }
    require(file.canonicalFile == file)
}

internal fun stat(file: File): JsonObject {
    verifyPath(file)
    if (!file.isFile && !file.isDirectory) throw Rejection("FILE_NOT_FOUND")
    return obj("name" to file.name, "directory" to file.isDirectory, "size" to file.length(), "modifiedMs" to file.lastModified())
}

internal fun digest(file: File): JsonObject {
    val snapshot = stat(file)
    require(file.isFile && file.length() <= FilePolicy.MAX_SIZE)
    val sha = MessageDigest.getInstance("SHA-256")
    // Compatibility checksum only. Integrity checks and publication always use SHA-256.
    val md5 = MessageDigest.getInstance("MD5")
    file.inputStream().use {
        val buffer = ByteArray(FilePolicy.CHUNK)
        while (true) {
            val n = it.read(buffer)
            if (n == -1) break
            sha.update(buffer, 0, n)
            md5.update(buffer, 0, n)
        }
    }
    if (snapshot != stat(file)) throw Rejection("FILE_CHANGED")
    snapshot.addProperty("sha256", sha.hex())
    snapshot.addProperty("md5", md5.hex())
    return snapshot
}

internal fun MessageDigest.hex() = digest().joinToString("") { "%02x".format(it) }

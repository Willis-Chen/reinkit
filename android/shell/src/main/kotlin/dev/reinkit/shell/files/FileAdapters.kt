package dev.reinkit.shell.files

import android.net.Uri
import android.os.Build
import android.os.Environment
import com.google.gson.JsonObject
import dev.reinkit.core.AppSignals
import dev.reinkit.core.FilePolicy
import dev.reinkit.core.Rejection
import dev.reinkit.platform.bool
import dev.reinkit.platform.obj
import dev.reinkit.platform.text
import dev.reinkit.shell.system.Commands
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.util.UUID
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

internal fun adapters(
    name: String,
    p: JsonObject,
    write: () -> Unit,
): JsonObject {
    write()
    return when (name) {
        "files.import", "files.scan" -> album(name, p, write)
        "files.debug.push", "files.debug.pull" -> debugFile(name, p, write)
        else -> throw Rejection("UNSUPPORTED_OPERATION")
    }
}

private fun album(
    name: String,
    p: JsonObject,
    write: () -> Unit,
): JsonObject {
    val fileName = FilePolicy.segment(p.text("name"))
    val dir = File("/storage/emulated/0/Pictures/ReinKit")
    val target = File(dir, fileName)
    require(target.extension.lowercase() in setOf("jpg", "jpeg", "png", "webp", "gif", "heic", "mp4", "webm", "3gp"))
    verifyPath(target)
    if (name == "files.import") {
        val source = workspace(p.text("path"))
        require(source.isFile && source.extension.lowercase() == target.extension.lowercase())
        if (target.exists()) throw Rejection("FILE_EXISTS")
        Files.createDirectories(dir.toPath())
        val temp = File.createTempFile(".reinkit-", ".tmp", dir)
        try {
            temp.outputStream().use { out ->
                source.inputStream().use { input -> input.copyTo(out, FilePolicy.CHUNK) }
            }
            write()
            Files.move(temp.toPath(), target.toPath())
        } finally {
            temp.delete()
        }
    }
    require(target.isFile)
    write()
    if (Build.VERSION.SDK_INT >= 30) {
        Commands.run("content", "call", "--uri", "content://media", "--method", "scan_file", "--arg", target.absolutePath)
    } else {
        // Q's scan_file provider requires a Parcelable URI, not a string argument.
        Commands.run(
            "am",
            "broadcast",
            "--user",
            "0",
            "-a",
            "android.intent.action.MEDIA_SCANNER_SCAN_FILE",
            "-d",
            Uri.fromFile(target).toString(),
        )
    }
    // Broadcast completion can precede indexing. And recent Android versions
    // may stringify a lazy Parcelable instead of the scanned row's URI.
    repeat(5) { attempt ->
        if (attempt > 0) Thread.sleep(100L * attempt)
        // segment validation excludes quotes and separators.
        val result =
            Commands.run(
                "content",
                "query",
                "--uri",
                "content://media/external/file",
                "--projection",
                "_id",
                "--where",
                "_data='${target.absolutePath}'",
            )
        val id = Regex("_id=([0-9]+)").find(result)?.groupValues?.get(1)
        if (id != null) {
            return obj("name" to target.name, "uri" to "content://media/external/file/$id", "scan" to "indexed")
        }
    }
    throw Rejection("MEDIA_SCAN_FAILED")
}

// Only the debug app's own files/reinkit sandbox. No raw shell, root or data-directory access.
private fun debugFile(
    name: String,
    p: JsonObject,
    write: () -> Unit,
): JsonObject {
    require(p.bool("allowDebugApp") && p.text("name").isNotBlank())
    val pkg = AppSignals.pkg(p.text("package"))
    val local = workspace(p.text("path"))
    val push = name == "files.debug.push"
    require(if (push) local.isFile && local.length() <= DEBUG_LIMIT else !local.exists())
    val privatePath = "files/reinkit/" + FilePolicy.segment(p.text("name"))

    fun run(vararg args: String): String = Commands.run("run-as", pkg, *args)
    try {
        val base = run("/system/bin/pwd")
        val data = Environment.getDataDirectory()
        require(File(base) == File(data, "data/$pkg") || File(base) == File(data, "user/0/$pkg"))
        if (push) {
            write()
            run("/system/bin/mkdir", "-p", "files")
            require(run("/system/bin/realpath", "files") == "$base/files")
            run("/system/bin/mkdir", "-p", "files/reinkit")
        }
        require(run("/system/bin/realpath", "files/reinkit") == "$base/files/reinkit")
        if (!push) {
            require(run("/system/bin/realpath", privatePath) == "$base/$privatePath")
            require(run("/system/bin/stat", "-c", "%F", privatePath) in setOf("regular file", "regular empty file"))
        }
        write()
        if (push) {
            val temp = "files/reinkit/.reinkit-${UUID.randomUUID()}"
            try {
                transfer(pkg, local, temp, true)
                write()
                val inode = run("/system/bin/stat", "-c", "%i", temp)
                run("/system/bin/mv", "-n", temp, privatePath)
                if (run("/system/bin/stat", "-c", "%i", privatePath) != inode) throw Rejection("FILE_EXISTS")
            } finally {
                run("/system/bin/rm", "-f", temp)
            }
        } else {
            val temp = staging()
            try {
                transfer(pkg, temp, privatePath, false)
                write()
                Files.createDirectories(local.parentFile!!.toPath())
                Files.move(temp.toPath(), local.toPath())
            } finally {
                temp.delete()
            }
        }
        return digest(local)
    } catch (e: Rejection) {
        if (e.reason == "COMMAND_FAILED") throw Rejection("DEBUG_FILE_UNAVAILABLE")
        throw e
    }
}

private const val DEBUG_LIMIT = 32L * 1024 * 1024

private fun transfer(
    pkg: String,
    local: File,
    remote: String,
    push: Boolean,
) {
    val flag = if (push) "of" else "if"
    val builder = ProcessBuilder("/system/bin/run-as", pkg, "/system/bin/dd", "$flag=$remote", "bs=65536")
    builder.environment().remove("CLASSPATH")
    val process = builder.start()
    val pump =
        FutureTask {
            val input = if (push) local.inputStream() else process.inputStream
            input.use { source ->
                val output = if (push) process.outputStream else local.outputStream()
                output.use { dest ->
                    val bytes = ByteArray(65536)
                    var total = 0L
                    while (true) {
                        val n = source.read(bytes)
                        if (n < 0) break
                        total += n
                        if (total > DEBUG_LIMIT) throw IOException("Size limit")
                        dest.write(bytes, 0, n)
                    }
                }
            }
        }
    try {
        thread(isDaemon = true, name = "reinkit-debug-file") { pump.run() }
        if (!process.waitFor(10, TimeUnit.SECONDS) || process.exitValue() != 0) throw Rejection("DEBUG_FILE_UNAVAILABLE")
        pump.get(1, TimeUnit.SECONDS)
    } catch (e: java.util.concurrent.ExecutionException) {
        throw Rejection("DEBUG_FILE_UNAVAILABLE")
    } catch (e: java.util.concurrent.TimeoutException) {
        throw Rejection("COMMAND_TIMEOUT")
    } finally {
        if (process.isAlive) process.destroyForcibly()
        process.outputStream.close()
        process.inputStream.close()
        process.errorStream.close()
    }
}

package dev.reinkit.shell.system

import dev.reinkit.core.Rejection
import java.io.ByteArrayOutputStream
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/** Private platform adapter. Callers supply a fixed executable and validate their own argument schema. */
internal object Commands {
    fun run(
        vararg args: String,
        timeoutMs: Long = 10000,
    ): String {
        val binary = args.first().removePrefix("/system/bin/")
        require(binary.matches(Regex("[A-Za-z0-9_-]+")) && args.none { it.contains('\u0000') })
        // Some Android 8 CLI scripts start with a comment instead of #!. Use the interpreter
        // only for known system scripts. Arguments are always separate argv entries.
        val path = "/system/bin/$binary"
        val legacy =
            android.os.Build.VERSION.SDK_INT < 29 && binary in legacyScripts &&
                java.io
                    .File(path)
                    .inputStream()
                    .use { it.read() == '#'.code && it.read() != '!'.code }
        val executable = if (legacy) listOf("/system/bin/sh", path) else listOf(path)
        val builder = ProcessBuilder(executable + args.drop(1)).redirectErrorStream(true)
        builder.environment().remove("CLASSPATH")
        val process = builder.start()
        val output = ByteArrayOutputStream()
        try {
            process.outputStream.close()
            val reader =
                thread(isDaemon = true, name = "reinkit-command") {
                    try {
                        process.inputStream.use { stream ->
                            val buffer = ByteArray(8192)
                            while (true) {
                                val count = stream.read(buffer)
                                if (count < 0) break
                                if (output.size() < MAX_OUTPUT) output.write(buffer, 0, count)
                            }
                        }
                    } catch (e: java.io.IOException) {
                        android.util.Log.d("ReinKitCommands", "$binary pipe closed")
                    }
                }
            if (!process.waitFor(timeoutMs, TimeUnit.MILLISECONDS)) throw Rejection("COMMAND_TIMEOUT")
            reader.join(1000)
            if (reader.isAlive || output.size() >= MAX_OUTPUT) throw Rejection("OUTPUT_TOO_LARGE")
            if (process.exitValue() != 0) throw Rejection("COMMAND_FAILED")
            return output.toString("UTF-8").trim()
        } finally {
            if (process.isAlive) process.destroyForcibly()
            process.inputStream.close()
        }
    }

    private val legacyScripts = setOf("ime", "pm", "wm", "input", "media", "svc", "content", "am", "settings")
    private const val MAX_OUTPUT = 4194304
}

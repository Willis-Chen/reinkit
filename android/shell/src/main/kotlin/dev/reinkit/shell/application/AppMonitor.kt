package dev.reinkit.shell.application

import android.util.Log
import com.google.gson.JsonObject
import dev.reinkit.core.AppSignals
import dev.reinkit.platform.bool
import dev.reinkit.platform.obj
import dev.reinkit.platform.text
import dev.reinkit.shell.system.Commands
import java.io.IOException
import kotlin.concurrent.thread

/** Opt-in, lease-bound structured event log reader. Raw lines are never retained or forwarded. */
internal class AppMonitor(
    private val notify: (JsonObject) -> Unit,
) {
    @Volatile private var active: Process? = null
    private val filters =
        arrayOf(
            "am_crash:I",
            "am_anr:I",
            "am_proc_died:I",
            "am_kill:I",
            "am_set_resumed_activity:I",
            "wm_set_resumed_activity:I",
            "am_resume_activity:I",
            "am_pause_activity:I",
            "wm_resume_activity:I",
            "wm_pause_activity:I",
            "*:S",
        )

    @Synchronized fun stop() {
        active?.destroy()
        active = null
    }

    @Synchronized fun configure(
        p: JsonObject,
        write: () -> Unit,
    ): JsonObject {
        val enable = p.bool("enabled")
        val pkg = if (p.has("package")) AppSignals.pkg(p.text("package")) else null
        write()
        stop()
        if (enable) {
            val process =
                ProcessBuilder(
                    listOf("/system/bin/logcat", "-b", "events", "-v", "epoch", "-T", "1") + filters,
                ).redirectErrorStream(true).start()
            active = process
            thread(name = "reinkit-app-events", isDaemon = true) {
                try {
                    process.inputStream.bufferedReader().useLines { lines ->
                        for (line in lines) {
                            if (synchronized(this) { active !== process }) break
                            val signal = AppSignals.parse(line) ?: continue
                            if (pkg == null || signal.packageName == pkg) notify(signal.json())
                        }
                    }
                } catch (e: IOException) {
                    if (synchronized(this) { active === process }) Log.w("ReinKitApp", "Event pipe closed")
                } finally {
                    process.destroy()
                    synchronized(this) { if (active === process) active = null }
                }
            }
        }
        return obj("ok" to true, "active" to enable)
    }
}

internal fun recentFailures(p: JsonObject): JsonObject {
    val pkg = if (p.has("package")) AppSignals.pkg(p.text("package")) else null
    val entries =
        Commands
            .run("logcat", "-b", "events", "-d", "-t", "500", "-v", "epoch", "am_crash:I", "am_anr:I", "*:S")
            .lineSequence()
            .mapNotNull(AppSignals::parse)
            .filter { pkg == null || it.packageName == pkg }
            .map { it.json() }
            .toList()
    return obj("failures" to entries)
}

private fun AppSignals.Signal.json() =
    obj("kind" to kind, "package" to packageName, "atMs" to epochMs, "pid" to pid, "activity" to activity)

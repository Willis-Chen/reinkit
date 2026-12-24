package dev.reinkit.shell.diagnostics

import android.content.Context
import android.content.pm.PackageManager
import android.os.SystemClock
import android.util.Log
import com.google.gson.JsonObject
import dev.reinkit.core.AppSignals
import dev.reinkit.core.DiagnosticsText
import dev.reinkit.core.DiagnosticsText.LogFilter
import dev.reinkit.core.DiagnosticsText.ProcessRow
import dev.reinkit.core.Rejection
import dev.reinkit.platform.bool
import dev.reinkit.platform.int
import dev.reinkit.platform.obj
import dev.reinkit.platform.text
import dev.reinkit.shell.application.recentFailures
import dev.reinkit.shell.system.Commands
import kotlin.concurrent.thread

/** No raw dumps or unrestricted buffers cross the control socket. */
internal class Diagnostics(
    context: Context,
    private val event: (String, JsonObject) -> Unit,
) {
    private val manager = context.packageManager

    @Volatile private var active: Thread? = null

    fun invoke(
        sessionId: String,
        name: String,
        p: JsonObject,
        write: () -> Unit,
    ): JsonObject {
        if (name == "diagnostics.monitor" && !p.bool("enabled")) {
            synchronized(this) {
                write()
                stopMonitoring()
            }
            return obj("active" to false)
        }
        val pkg = AppSignals.pkg(p.text("package"))
        if (name == "diagnostics.failures") return recentFailures(p)
        val rows = processes(pkg)
        if (name == "diagnostics.health") {
            return obj(
                "package" to pkg,
                "running" to rows.isNotEmpty(),
                "processes" to rows,
                "failures" to recentFailures(p)["failures"],
            )
        }
        val row =
            if (p.has("pid")) {
                val pid = p.int("pid", 1..Int.MAX_VALUE)
                rows.find { it.pid == pid }
            } else {
                rows.find { it.name == pkg } ?: rows.singleOrNull()
            }
        if (name == "diagnostics.process") {
            if (row == null && p.has("pid")) throw Rejection("PROCESS_NOT_FOUND")
            return obj("processes" to rows, "memory" to row?.let(::memory), "pid" to row?.pid)
        }
        if (row == null) throw Rejection("PROCESS_NOT_FOUND")
        return when (name) {
            "diagnostics.frames" -> {
                val text = Commands.run("dumpsys", "gfxinfo", row.pid.toString())
                if (!text.contains("pid ${row.pid} [${row.name}]")) throw Rejection("FRAME_STATS_UNAVAILABLE")
                val data = DiagnosticsText.frames(text)
                if (data.isEmpty()) throw Rejection("FRAME_STATS_UNAVAILABLE")
                obj("pid" to row.pid, "frames" to data)
            }

            "diagnostics.logs", "diagnostics.monitor" -> {
                val filter =
                    LogFilter(
                        if (p.has("tag")) p.text("tag") else null,
                        p.text("minLevel", "I"),
                        p.bool("includeMessage", false),
                    )
                if (name == "diagnostics.logs") {
                    if (filter.includeMessage) write()
                    val entries = logs(pkg, row, filter).takeLast(p.int("limit", 1..100, 50))
                    if (filter.includeMessage) write()
                    obj("pid" to row.pid, "entries" to entries)
                } else {
                    monitor(sessionId, pkg, p, row, filter, write)
                }
            }

            else -> {
                throw Rejection("OPERATION_UNKNOWN")
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun processes(pkg: String): List<ProcessRow> {
        val uid =
            try {
                manager.getApplicationInfo(pkg, 0).uid
            } catch (_: PackageManager.NameNotFoundException) {
                throw Rejection("APP_NOT_INSTALLED")
            }
        val text =
            try {
                Commands.run("ps", "-A", "-o", "PID,UID,STAT,RSS,VSZ,%CPU,ETIME,NAME")
            } catch (e: Rejection) {
                if (e.reason != "COMMAND_FAILED") throw e
                // Older toybox builds do not expose the full set of columns.
                Commands.run("ps", "-A", "-o", "PID,UID,STAT,NAME").lineSequence().joinToString("\n") {
                    val fields = it.trim().split(Regex("\\s+"), limit = 4)
                    fields.take(3).joinToString(" ") + " - - - - " + fields.last()
                }
            }
        return text
            .lineSequence()
            .mapNotNull { DiagnosticsText.process(it, uid, pkg) }
            .take(128)
            .toList()
    }

    private fun memory(row: ProcessRow): Map<String, Long>? {
        val text = Commands.run("dumpsys", "meminfo", row.pid.toString())
        if (!text.contains("pid ${row.pid} [${row.name}]")) return null
        return DiagnosticsText.memory(text).takeIf { it.isNotEmpty() }
    }

    private fun logs(
        pkg: String,
        row: ProcessRow,
        filter: LogFilter,
    ): List<DiagnosticsText.LogRow> {
        val age = row.elapsedSeconds ?: throw Rejection("LOG_SCOPE_UNAVAILABLE")
        val earliest = System.currentTimeMillis() - (age + 1) * 1000
        val text =
            Commands.run(
                "logcat",
                "-b",
                "main",
                "-b",
                "system",
                "-b",
                "crash",
                "--pid=${row.pid}",
                "-t",
                "500",
                "-v",
                "epoch",
                "*:${filter.minLevel}",
            )
        // Never deliver buffered output if the process died or its identity changed.
        verify(pkg, row)
        return text
            .lineSequence()
            .mapNotNull { DiagnosticsText.log(it, row.pid, filter) }
            .filter { it.atMs >= earliest }
            .toList()
    }

    private fun verify(
        pkg: String,
        row: ProcessRow,
    ): ProcessRow =
        processes(pkg).firstOrNull {
            it.pid == row.pid && it.uid == row.uid && it.name == row.name && (it.elapsedSeconds ?: 0) >= (row.elapsedSeconds ?: 0)
        } ?: throw Rejection("PROCESS_CHANGED")

    @Synchronized fun stopMonitoring() {
        active?.interrupt()
        active = null
    }

    @Synchronized private fun monitor(
        id: String,
        pkg: String,
        p: JsonObject,
        row: ProcessRow,
        filter: LogFilter,
        write: () -> Unit,
    ): JsonObject {
        val interval = p.int("intervalMs", 500..10000, 2000)
        val duration = p.int("durationMs", 500..120000, 30000)
        val includeLogs = p.bool("includeLogs", false)
        require(!filter.includeMessage || includeLogs)
        if (includeLogs && row.elapsedSeconds == null) throw Rejection("LOG_SCOPE_UNAVAILABLE")
        val deadline = SystemClock.elapsedRealtime() + duration
        var since = System.currentTimeMillis()
        write()
        stopMonitoring()
        val worker =
            thread(start = false, isDaemon = true, name = "reinkit-diagnostics") {
                val me = Thread.currentThread()
                var reason = "elapsed"
                try {
                    while (active === me && SystemClock.elapsedRealtime() < deadline) {
                        write()
                        val sample = verify(pkg, row)
                        val entries = if (includeLogs) logs(pkg, sample, filter).filter { it.atMs > since } else emptyList()
                        if (entries.isNotEmpty()) since = entries.last().atMs
                        val batch =
                            obj(
                                "kind" to "sample",
                                "package" to pkg,
                                "atMs" to System.currentTimeMillis(),
                                "process" to sample,
                                "entries" to entries.takeLast(32),
                                "truncated" to (entries.size > 32),
                            )
                        write()
                        if (active !== me) break
                        event(id, batch)
                        Thread.sleep(minOf(interval.toLong(), (deadline - SystemClock.elapsedRealtime()).coerceAtLeast(0)))
                    }
                } catch (_: InterruptedException) {
                    reason = "stopped"
                } catch (e: Rejection) {
                    reason = e.reason
                } catch (e: Exception) {
                    Log.w("ReinKitDiagnostics", "Monitor failed: ${e.javaClass.simpleName}")
                    reason = "unavailable"
                } finally {
                    val ended =
                        synchronized(this) {
                            if (active === me) {
                                active = null
                                true
                            } else {
                                false
                            }
                        }
                    if (ended) event(id, obj("kind" to "ended", "package" to pkg, "reason" to reason))
                }
            }
        active = worker
        worker.start()
        return obj("active" to true, "pid" to row.pid, "durationMs" to duration)
    }
}

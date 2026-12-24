package dev.reinkit.core

/** Interpret fixed-column Android diagnostic reports. Missing fields remain unknown. */
object DiagnosticsText {
    private val spaces = Regex("\\s+")
    private val elapsed = Regex("""(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)""")
    private val logLine =
        Regex(
            """^\s*(\d+)[.](\d{3})\s+(\d+)\s+(\d+)\s+([VDIWEF])\s+([A-Za-z0-9_.-]{1,64})\s*:\s?(.*)$""",
        )
    private val sensitive =
        Regex(
            """(?i)password|passwd|secret|bearer|authorization|cookie|token|api[_-]?key|credential|session[_-]?id|https?://|[A-Za-z0-9_=-]{40}""",
        )
    private const val LEVELS = "VDIWEF"

    data class ProcessRow(
        val pid: Int,
        val uid: Int,
        val name: String,
        val state: String,
        val rssKiB: Long?,
        val vsizeKiB: Long?,
        val cpuPercent: Double?,
        val elapsedSeconds: Long?,
    )

    data class LogRow(
        val atMs: Long,
        val pid: Int,
        val tid: Int,
        val level: String,
        val tag: String,
        val message: String?,
    )

    data class LogFilter(
        val tag: String?,
        val minLevel: String,
        val includeMessage: Boolean,
    ) {
        init {
            require(minLevel.length == 1 && minLevel in LEVELS)
            require(tag == null || Regex("[a-zA-Z0-9_.-]{1,64}").matches(tag))
            require(!includeMessage || tag != null)
        }
    }

    fun process(
        line: String,
        uid: Int,
        pkg: String,
    ): ProcessRow? {
        val fields = line.trim().split(spaces, limit = 8)
        if (fields.size != 8 || fields[1].toIntOrNull() != uid) return null
        val name = fields[7]
        if (name != pkg && !name.startsWith("$pkg:")) return null
        val seconds =
            elapsed.matchEntire(fields[6])?.groupValues?.let {
                (it[1].toLongOrNull() ?: 0) * 86400 + (it[2].toLongOrNull() ?: 0) * 3600 + it[3].toLong() * 60 + it[4].toLong()
            }
        return ProcessRow(
            fields[0].toIntOrNull() ?: return null,
            uid,
            name,
            fields[2],
            fields[3].toLongOrNull(),
            fields[4].toLongOrNull(),
            fields[5].removeSuffix("%").toDoubleOrNull()?.takeIf { it.isFinite() && it >= 0 },
            seconds,
        )
    }

    fun log(
        line: String,
        pid: Int,
        filter: LogFilter,
    ): LogRow? {
        val fields = logLine.matchEntire(line)?.groupValues ?: return null
        if (fields[3].toIntOrNull() != pid || LEVELS.indexOf(fields[5]) < LEVELS.indexOf(filter.minLevel)) return null
        if (filter.tag != null && filter.tag != fields[6]) return null
        val message =
            if (filter.includeMessage) {
                val raw = fields[7]
                if (sensitive.containsMatchIn(raw)) "[redacted]" else raw.take(512)
            } else {
                null
            }
        return LogRow(
            (fields[1].toLongOrNull() ?: return null) * 1000 + fields[2].toLong(),
            pid,
            fields[4].toIntOrNull() ?: return null,
            fields[5],
            fields[6],
            message,
        )
    }

    private fun numbers(
        text: String,
        patterns: Map<String, String>,
    ) = patterns
        .mapNotNull { (key, pattern) ->
            Regex("^\\s*(?:$pattern)\\s*(\\d+)", RegexOption.MULTILINE)
                .find(text)
                ?.groupValues
                ?.get(1)
                ?.toLongOrNull()
                ?.let { key to it }
        }.toMap()

    fun memory(text: String) =
        numbers(
            text,
            mapOf(
                "pssKiB" to "TOTAL(?: PSS)?:",
                "javaHeapKiB" to "Java Heap:",
                "nativeHeapKiB" to "Native Heap:",
                "graphicsKiB" to "Graphics:",
            ),
        )

    fun frames(text: String) =
        numbers(
            text,
            mapOf(
                "total" to "Total frames rendered:",
                "janky" to "Janky frames:",
                "missedVsync" to "Number Missed Vsync:",
                "p50Ms" to "50th percentile:",
                "p90Ms" to "90th percentile:",
                "p95Ms" to "95th percentile:",
                "p99Ms" to "99th percentile:",
            ),
        )
}

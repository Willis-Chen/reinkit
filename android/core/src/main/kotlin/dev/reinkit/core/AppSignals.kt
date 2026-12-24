package dev.reinkit.core

/** Parse only structured package/activity names. Never forward log contents or exception messages. */
object AppSignals {
    private val packagePattern = Regex("[a-zA-Z][a-zA-Z0-9_]*(?:[.][a-zA-Z][a-zA-Z0-9_]*)*")
    private val activityPattern = Regex("[a-zA-Z_.$][a-zA-Z0-9_.$]*")
    private val componentPattern = Regex("""\bu0\s+([\w.]+)/([\w.$]+)(?=\s|\}|$)""")
    private val eventPattern =
        Regex(
            """^\s*(\d+[.]\d+)\s+.*?\s((?:wm|am)_(?:set_resumed_activity|resume_activity|pause_activity|anr|crash|proc_died|kill))\s*:\s*\[([^\]]+)\]""",
        )

    data class Foreground(
        val packageName: String,
        val activity: String,
    )

    data class Signal(
        val kind: String,
        val packageName: String,
        val epochMs: Long,
        val pid: Int? = null,
        val activity: String? = null,
    )

    fun pkg(name: String) = name.also { require(it.length <= 255 && packagePattern.matches(it)) }

    fun component(
        name: String,
        activity: String,
    ): String {
        require(activity.length in 1..512 && !activity.contains("..") && activityPattern.matches(activity))
        return "${pkg(name)}/$activity"
    }

    private fun componentOn(line: String): Foreground? {
        val match = componentPattern.find(line) ?: return null
        return Foreground(match.groupValues[1], match.groupValues[2])
    }

    // The focused window can belong to a different app than the resumed activity.
    fun focusedWindow(dump: String) = dump.lineSequence().firstOrNull { it.trimStart().startsWith("mCurrentFocus=") }?.let(::componentOn)

    fun foreground(dump: String): Foreground? {
        var fallback: Foreground? = null
        for (line in dump.lineSequence()) {
            val field = line.trimStart()
            if (field.startsWith("topResumedActivity") || field.startsWith("mResumedActivity") ||
                field.startsWith("ResumedActivity:") || field.startsWith("mFocusedActivity") || field.startsWith("mCurrentFocus=")
            ) {
                val activity = componentOn(line) ?: continue
                if (field.startsWith("topResumedActivity")) return activity
                if (fallback == null) fallback = activity
            }
        }
        return fallback
    }

    fun parse(line: String): Signal? {
        val (_, time, tag, body) = eventPattern.find(line)?.groupValues ?: return null
        val fields = body.split(',', limit = 6)
        if (fields.size < 3 || fields[0] != "0") return null
        val ms = (time.toDouble() * 1000).toLong()
        val kind =
            when (tag.substringAfter('_')) {
                "crash" -> "crash"
                "anr" -> "anr"
                "proc_died", "kill" -> "exit"
                "pause_activity" -> "background"
                else -> "foreground"
            }
        if (kind == "foreground" || kind == "background") {
            val value = fields.firstOrNull { it.contains('/') } ?: return null
            val pkg = value.substringBefore('/')
            val activity = value.substringAfter('/')
            if (!packagePattern.matches(pkg) || !activityPattern.matches(activity)) return null
            return Signal(kind, pkg, ms, activity = activity)
        }
        val pkg = fields[2].substringBefore(':')
        if (!packagePattern.matches(pkg)) return null
        return Signal(kind, pkg, ms, pid = fields[1].toIntOrNull() ?: return null)
    }
}

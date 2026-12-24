package dev.reinkit.core

import java.util.UUID

/** Only the active client's EditorInfo is authoritative. Never search StartInput history for a field. */
object EditorFocus {
    private val window = Regex("""(?m)^\s*m(?:Cur)?FocusedWindow=([^\s]+)""")
    private val editor = Regex("""(?m)^[ \t]*mCurrentEditorInfo:[ \t]*\r?\n((?:[ \t]+[^\n]*\n){1,10})""")
    private val type = Regex("""\binputType=0x([0-9a-fA-F]{1,8})\b""")
    private val pkg = Regex("""\bpackageName=([A-Za-z0-9_.]+)\b""")
    private val field = Regex("""\bfieldId=(-?[0-9]+|0x[0-9a-fA-F]+)\b""")
    private val display = Regex("""\bmCurTokenDisplayId=(-?\d+)""")
    private val clientDisplay = Regex("""(?m)^\s*m(?:Cur)?FocusedWindowClient=[^\n]*\bmSelfReportedDisplayId=(-?\d+)""")
    private val active = Regex("""\bmActive=(true|false)\b""")
    private val sequence = Regex("""\bmCurSeq=(\d+)""")
    private val bound = Regex("""\bmBindSequence=(-?\d+)""")

    fun read(dump: String): String? {
        val manager = dump.substringBefore("Input method client state")
        val target =
            window
                .findAll(manager)
                .map { it.groupValues[1] }
                .distinct()
                .singleOrNull() ?: return null
        if (target == "null" || clientDisplay.findAll(manager).any { it.groupValues[1] != "0" }) return null
        if (display.findAll(manager).any { it.groupValues[1] != "0" }) return null
        val client = dump.substringAfter("Input method client state", "").substringBefore("Input method service state")
        if (active.find(client)?.groupValues?.get(1) != "true") return null
        val seq = sequence.find(manager)?.groupValues?.get(1)
        if (seq != null && bound.find(client)?.groupValues?.get(1) != seq) return null
        val info =
            editor
                .findAll(client)
                .singleOrNull()
                ?.groupValues
                ?.get(1) ?: return null
        val bits =
            type
                .find(info)
                ?.groupValues
                ?.get(1)
                ?.toLongOrNull(16)
                ?.toInt() ?: return null
        val owner = pkg.find(info)?.groupValues?.get(1) ?: return null
        val id = field.find(info)?.groupValues?.get(1) ?: return null
        // Keep text, suggestions, package and Binder identities on the device.
        return UUID.nameUUIDFromBytes("$target/$owner/$id/$bits".toByteArray()).toString()
    }
}

package dev.reinkit.companion.ui

/** Width affects punctuation only. Letters, digits, spaces and emoji are unchanged. */
internal fun punctuation(
    key: Char,
    full: Boolean,
): String {
    if (!full) return key.toString()
    return when (key) {
        ',' -> "，"
        '.' -> "。"
        '\\' -> "、"
        '[' -> "【"
        ']' -> "】"
        '<' -> "《"
        '>' -> "》"
        '$' -> "￥"
        '^' -> "……"
        '_' -> "——"
        else -> if (key in '!'..'~' && !key.isLetterOrDigit()) (key + 0xfee0).toString() else key.toString()
    }
}

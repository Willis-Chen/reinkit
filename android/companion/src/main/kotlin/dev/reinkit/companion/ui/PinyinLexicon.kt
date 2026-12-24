package dev.reinkit.companion.ui

import java.io.InputStream

/** Immutable, frequency-ranked dictionary. Only unpack rows matching the current spelling. */
internal class PinyinLexicon(
    input: InputStream,
) {
    private val rows = input.bufferedReader().readLines()

    data class Candidate(
        val word: String,
        val remaining: String,
    )

    private data class Phrase(
        val word: String,
        val cost: Int,
    )

    private fun lookup(key: String): String? {
        val prefix = "$key "
        val index = rows.binarySearch { if (it.startsWith(prefix)) 0 else it.compareTo(prefix) }
        return rows.getOrNull(index)?.substring(prefix.length)
    }

    fun candidates(spelling: String): List<Candidate> {
        val text = spelling.trimEnd('\'')
        if (text.isEmpty()) return emptyList()
        // Best complete segmentation at each offset. A shorter word can also be
        // picked manually, leaving the rest of the spelling for the next choice.
        val best = arrayOfNulls<Phrase>(text.length + 1)
        best[text.length] = Phrase("", 0)
        val choices = mutableListOf<Candidate>()
        for (start in text.indices.reversed()) {
            if (text[start] == '\'') {
                best[start] = best[start + 1]
                continue
            }
            for (end in minOf(start + 23, text.length) downTo start + 1) {
                val suffix = best[end]
                if (start != 0 && suffix == null) continue
                val row = lookup(text.substring(start, end)) ?: continue
                val cost = row.substringBefore(' ').toInt()
                val words = row.substringAfter(' ')
                if (cost == 0) {
                    // Prefix completions are suggestions, never words inside a sentence.
                    if (start == 0 && end == text.length) {
                        for (word in words.split(' ')) choices.add(Candidate(word, ""))
                    }
                    continue
                }
                if (suffix != null && cost + suffix.cost < (best[start]?.cost ?: Int.MAX_VALUE)) {
                    best[start] = Phrase(words.substringBefore(' ') + suffix.word, cost + suffix.cost)
                }
                if (start == 0) {
                    val remaining = text.substring(end).trimStart('\'')
                    for (word in words.split(' ')) choices.add(Candidate(word, remaining))
                }
            }
        }
        best[0]?.let { choices.add(0, Candidate(it.word, "")) }
        return choices.distinctBy { it.word }
    }
}

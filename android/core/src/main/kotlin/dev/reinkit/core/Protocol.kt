package dev.reinkit.core

object Protocol {
    // Ordered by server preference. Versions are exact strings, not decimals.
    val versions = listOf("0.1")

    fun negotiate(offered: Collection<String>): String? = versions.firstOrNull { it in offered }
}

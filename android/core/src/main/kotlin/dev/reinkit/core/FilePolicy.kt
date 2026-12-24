package dev.reinkit.core

/** Paths on the wire are slash-separated and always relative to a designated root. */
object FilePolicy {
    const val CHUNK = 128 * 1024
    const val MAX_SIZE = 8L * 1024 * 1024 * 1024
    private val safe = Regex("""[\p{L}\p{N}_. -]+""")

    fun segment(name: String): String {
        require(name.isNotBlank() && name != "." && name != ".." && name.toByteArray().size <= 240 && safe.matches(name))
        return name
    }

    fun path(value: String): String {
        require(value.length in 1..1024)
        val parts = value.split('/')
        require(parts.size <= 32)
        parts.forEach { segment(it) }
        return value
    }

    fun sha256(value: String): String = value.also { require(Regex("[0-9a-f]{64}").matches(it)) }

    fun chunk(
        size: Long,
        offset: Long,
        length: Int,
    ) {
        require(size in 0..MAX_SIZE && length in 1..CHUNK && offset in 0..size - length)
    }
}

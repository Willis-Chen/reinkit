package dev.reinkit.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class FilePolicyTest {
    @Test
    fun refusesAbsoluteNestedEscapesAndCommands() {
        assertEquals("测试 1/ok.png", FilePolicy.path("测试 1/ok.png"))
        for (path in listOf("", "..", "/a", "a/../b", "a//b", "$", "q\\r", "a;id", "a\n", "a/", "a".repeat(241), "a/".repeat(32) + "z")) {
            assertFailsWith<IllegalArgumentException> { FilePolicy.path(path) }
        }
    }

    @Test
    fun boundedChunksAboveTwoGiB() {
        val end = FilePolicy.MAX_SIZE
        FilePolicy.chunk(end, end - FilePolicy.CHUNK, FilePolicy.CHUNK)
        assertFailsWith<IllegalArgumentException> { FilePolicy.chunk(end, end - 1, 2) }
        assertFailsWith<IllegalArgumentException> { FilePolicy.chunk(end, 0, FilePolicy.CHUNK + 1) }
        assertFailsWith<IllegalArgumentException> { FilePolicy.chunk(end, Long.MAX_VALUE, 2) }
        assertFailsWith<IllegalArgumentException> { FilePolicy.sha256("a".repeat(63)) }
    }
}

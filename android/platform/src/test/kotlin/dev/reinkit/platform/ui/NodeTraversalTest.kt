package dev.reinkit.platform.ui

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class NodeTraversalTest {
    @Test
    fun deepAndWideTreesKeepOrderAndAncestorStateWithoutRecursion() {
        val visited = mutableListOf<Int>()
        val recycled = mutableListOf<Int>()
        // A chain ending in a wide fan-out. Only the last leaf is of interest.
        walkNodes(
            0,
            {
                if (it < 10000) {
                    1
                } else if (it == 10000) {
                    2500
                } else {
                    0
                }
            },
            { node, i -> node + i + 1 },
            { recycled.add(it) },
        ) { node, i, depth, parent ->
            assertEquals(minOf(node, 10001), depth)
            assertEquals(if (node == 0) null else (node - i - 1).toString(), parent?.ref)
            visited.add(node)
            if (node == 12500) assertTrue(parent?.sensitive == true)
            Ancestor(node.toString(), node == 2 || parent?.sensitive == true)
        }
        assertEquals((0..12500).toList(), visited)
        assertEquals(visited, recycled.sorted())
    }

    @Test
    fun missingChildrenKeepSiblingIndicesAndNestedActionPaths() {
        val children =
            mapOf(
                "root" to listOf(null, "before", null, "group", "after", null),
                "group" to listOf(null, "first", null, "tail", null),
            )
        val visited = mutableListOf<String>()
        val recycled = mutableListOf<String>()

        fun walk(target: String? = null) {
            visited.clear()
            recycled.clear()
            walkNodes(
                "root",
                { children[it]?.size ?: 0 },
                { node, index -> children.getValue(node)[index] },
                { recycled.add(it) },
            ) { node, index, depth, parent ->
                val ref = if (parent == null) "0" else "${parent.ref}.$index"
                assertEquals(depth, ref.count { it == '.' })
                visited.add("$node:$ref")
                if (ref == target) null else Ancestor(ref, false)
            }
        }

        walk()
        assertEquals(listOf("root:0", "before:0.1", "group:0.3", "first:0.3.1", "tail:0.3.3", "after:0.4"), visited)
        assertEquals(listOf("before", "first", "tail", "group", "after", "root"), recycled)

        // An old path through an empty slot must not select the next sibling.
        walk("0.3.2")
        assertEquals("after:0.4", visited.last())
        walk("0.3.3")
        assertEquals("tail:0.3.3", visited.last())
        assertEquals(listOf("before", "first", "tail", "group", "root"), recycled)
    }

    @Test
    fun recycleAncestorsOnCycleMissingChildExceptionAndEarlyAction() {
        val recycled = mutableListOf<Int>()

        fun walk(next: () -> Int?) {
            recycled.clear()
            walkNodes(0, { 1 }, { node, _ -> if (node == 0) 1 else next() }, { recycled.add(it) }) { node, _, _, _ ->
                if (node == 2) null else Ancestor(node.toString(), false)
            }
        }

        assertEquals("UI_TREE_CYCLE", assertFailsWith<TreeReadFailure> { walk { 0 } }.code)
        assertEquals(listOf(0, 1, 0), recycled)
        walk { null }
        assertEquals(listOf(1, 0), recycled)
        assertFailsWith<IllegalStateException> { walk { error("service lost") } }
        assertEquals(listOf(1, 0), recycled)
        walk { 2 }
        assertEquals(listOf(2, 1, 0), recycled)
    }

    @Test
    fun equalSiblingsAreNotACycle() {
        val visited = mutableListOf<Int>()
        walkNodes(0, { if (it == 0) 2 else 0 }, { _, _ -> 1 }, {}) { _, index, _, _ ->
            visited.add(index)
            Ancestor(index.toString(), false)
        }
        assertEquals(listOf(0, 0, 1), visited)
    }
}

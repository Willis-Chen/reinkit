package dev.reinkit.platform.ui

internal class TreeReadFailure(
    val code: String,
) : RuntimeException(code)

internal data class Ancestor(
    val ref: String,
    val sensitive: Boolean,
)

private class Frame<N>(
    val node: N,
    val index: Int,
) {
    var ancestor: Ancestor? = null
    var next = 0
    var count = 0
}

// Only the active path owns nodes. Equal siblings are valid, equal ancestors are cycles.
// A null visit result stops an action lookup, never a tree read.
internal fun <N : Any> walkNodes(
    root: N,
    childCount: (N) -> Int,
    child: (N, Int) -> N?,
    recycle: (N) -> Unit,
    visit: (N, Int, Int, Ancestor?) -> Ancestor?,
) {
    val stack = ArrayDeque<Frame<N>>()
    val path = HashSet<N>()
    stack.addLast(Frame(root, 0))
    try {
        while (stack.isNotEmpty()) {
            val frame = stack.last()
            if (frame.ancestor == null) {
                if (!path.add(frame.node)) throw TreeReadFailure("UI_TREE_CYCLE")
                val depth = stack.lastIndex
                frame.ancestor = visit(frame.node, frame.index, depth, stack.getOrNull(depth - 1)?.ancestor) ?: return
                frame.count = childCount(frame.node)
            }
            if (frame.next < frame.count) {
                val index = frame.next++
                // Android may return null for a reported child. Keep the original indices for later siblings.
                val next = child(frame.node, index) ?: continue
                stack.addLast(Frame(next, index))
            } else {
                stack.removeLast()
                path.remove(frame.node)
                recycle(frame.node)
            }
        }
    } finally {
        while (stack.isNotEmpty()) recycle(stack.removeLast().node)
    }
}

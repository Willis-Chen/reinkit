package dev.reinkit.core

import com.google.gson.JsonArray
import com.google.gson.JsonObject

/** A bounded selector against a fresh flat tree. Parent links never cross the current snapshot. */
class UiSelector(
    private val query: JsonObject,
) {
    private val test: Regex?
    private val index: Int?
    private val ancestor: UiSelector?

    init {
        require(query.keySet().all { it in FIELDS })
        val point = query.has("x") || query.has("y")
        if (point) require(query.has("x") && query.has("y"))
        for ((key, v) in query.entrySet()) {
            when (key) {
                "ancestor" -> {
                    require(v.isJsonObject && !v.asJsonObject.has("ancestor") && !v.asJsonObject.has("index"))
                }

                "x", "y", "index", "depth", "windowId" -> {
                    require(
                        v.isJsonPrimitive && v.asJsonPrimitive.isNumber && v.asInt >= 0 && v.asDouble == v.asInt.toDouble(),
                    )
                }

                in FLAGS -> {
                    require(v.isJsonPrimitive && v.asJsonPrimitive.isBoolean)
                }

                else -> {
                    require(v.isJsonPrimitive && v.asJsonPrimitive.isString)
                }
            }
        }
        index = query["index"]?.asInt
        ancestor = query["ancestor"]?.asJsonObject?.let(::UiSelector)
        test =
            query["textRegex"]?.asString?.let {
                // For untrusted selectors only allow a linear subset. No groups, backrefs or counted repeats.
                require(it.length <= 128 && it.none { c -> c in "(){}\\|" } && it.count { c -> c in "*+?" } <= 1)
                Regex(it)
            }
    }

    private fun matches(node: JsonObject): Boolean {
        for ((k, v) in query.entrySet()) {
            when (k) {
                "ancestor", "index", "y" -> {
                    continue
                }

                "x" -> {
                    val rect = node.getAsJsonArray("bounds") ?: return false
                    val y = query["y"].asInt
                    if (v.asInt !in rect[0].asInt until rect[2].asInt || y !in rect[1].asInt until rect[3].asInt) return false
                }

                "textContains" -> {
                    if (node["text"]?.asString?.contains(v.asString) != true) return false
                }

                "textRegex" -> {
                    if (!checkNotNull(test).containsMatchIn(node["text"]?.asString.orEmpty())) return false
                }

                else -> {
                    if (node[k] != v) return false
                }
            }
        }
        return true
    }

    fun select(nodes: JsonArray): List<JsonObject> {
        val rows = nodes.map { it.asJsonObject }
        val byRef = rows.associateBy { it["ref"].asString }
        val hits =
            rows.filter { row ->
                if (!matches(row)) return@filter false
                if (ancestor != null) {
                    var item = row
                    val seen = hashSetOf(row["ref"].asString)
                    while (true) {
                        item = byRef[item["parent"]?.asString] ?: return@filter false
                        if (!seen.add(item["ref"].asString)) return@filter false
                        if (ancestor.matches(item)) return@filter true
                    }
                }
                true
            }
        val sorted = if (query.has("x")) hits.sortedByDescending { it["depth"]?.asInt } else hits
        return if (index == null) sorted else listOfNotNull(sorted.getOrNull(index))
    }

    companion object {
        private val FLAGS =
            setOf(
                "focused",
                "accessibilityFocused",
                "clickable",
                "longClickable",
                "selected",
                "checked",
                "enabled",
                "editable",
                "visible",
                "scrollable",
                "sensitive",
            )
        private val FIELDS =
            FLAGS +
                setOf(
                    "id",
                    "ref",
                    "name",
                    "role",
                    "text",
                    "textContains",
                    "textRegex",
                    "description",
                    "package",
                    "className",
                    "ancestor",
                    "parent",
                    "windowId",
                    "depth",
                    "index",
                    "x",
                    "y",
                )
    }
}

/** Produce an incremental result against a caller-provided list. No cross-session snapshot cache. */
fun uiDelta(
    nodes: JsonArray,
    known: JsonArray,
): JsonObject {
    val missing = known.map { it.asString }.toMutableSet()
    val changed = JsonArray()
    val order = JsonArray()
    for (node in nodes) {
        val id = node.asJsonObject["ref"].asString
        order.add(id)
        if (!missing.remove(id)) changed.add(node)
    }
    return JsonObject().apply {
        add("added", changed)
        add("removed", JsonArray().apply { missing.forEach { add(it) } })
        add("order", order)
    }
}

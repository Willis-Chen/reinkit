package dev.reinkit.core

import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class UiSelectorTest {
    private val rows =
        JsonParser
            .parseString(
                """
        [
          {"ref":"r","id":"main","depth":0,"bounds":[0,0,120,160]},
          {"ref":"a","parent":"r","text":"hello","visible":true,"depth":1,"bounds":[12,15,90,31]},
          {"ref":"b","parent":"r","text":"hello 2","visible":false,"depth":1,"bounds":[12,32,90,52]}
        ]
    """,
            ).asJsonArray

    private fun refs(json: String) = UiSelector(JsonParser.parseString(json).asJsonObject).select(rows).map { it["ref"].asString }

    @Test
    fun queryByTextParentAndPosition() {
        assertEquals(listOf("a"), refs("""{"textRegex":"^hell.*","visible":true,"ancestor":{"id":"main"}}"""))
        assertEquals(listOf("b"), refs("""{"textContains":"ell","index":1}"""))
        assertEquals(listOf("r"), refs("""{"x":90,"y":15}"""))
        assertEquals(listOf("a", "r"), refs("""{"x":12,"y":15}"""))
        assertEquals(emptyList(), refs("""{"parent":"unknown"}"""))
    }

    @Test
    fun rejectUnboundedOrAmbiguousSelectors() {
        for (selector in listOf(
            """{"x":1}""",
            """{"visible":1}""",
            """{"unknown":"x"}""",
            """{"index":-1}""",
            """{"textRegex":"(a+)+"}""",
        )) {
            assertFailsWith<IllegalArgumentException> { refs(selector) }
        }
    }

    @Test
    fun deltaIncludesNewAndRemovedReferencesAndCompleteOrder() {
        val delta = uiDelta(rows, JsonParser.parseString("""["x","a","r"]""").asJsonArray)
        assertEquals(listOf("x"), delta["removed"].asJsonArray.map { it.asString })
        assertEquals(listOf("b"), delta["added"].asJsonArray.map { it.asJsonObject["ref"].asString })
        assertEquals(listOf("r", "a", "b"), delta["order"].asJsonArray.map { it.asString })
    }

    @Test
    fun deepAncestorAndLargeDeltaRetainTailReferences() {
        val known = JsonArray()
        val tree = JsonArray()
        for (i in 0..2000) {
            known.add("n$i")
            tree.add(
                JsonObject().apply {
                    addProperty("ref", "n$i")
                    if (i > 0) addProperty("parent", "n${i - 1}")
                },
            )
        }
        val selector = UiSelector(JsonParser.parseString("""{"ref":"n2000","ancestor":{"ref":"n0"}}""").asJsonObject)
        assertEquals(listOf(tree[2000]), selector.select(tree))
        val delta = uiDelta(tree, known)
        assertEquals(known, delta["order"])
        assertEquals(0, delta.getAsJsonArray("added").size())
        tree[5].asJsonObject.addProperty("parent", "n2000")
        assertEquals(emptyList(), selector.select(tree))
    }
}

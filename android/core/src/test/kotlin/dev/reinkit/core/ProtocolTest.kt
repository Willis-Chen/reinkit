package dev.reinkit.core

import org.json.JSONArray
import kotlin.test.Test
import kotlin.test.assertEquals

class ProtocolTest {
    @Test
    fun agreesWithSharedVersionCases() {
        val fixture = checkNotNull(javaClass.getResource("/versions.json"))
        val cases = JSONArray(fixture.readText())
        check(cases.length() > 0)
        for (i in 0 until cases.length()) {
            val case = cases.getJSONObject(i)
            val versions = case.getJSONArray("offered")
            val offered = List(versions.length(), versions::getString)
            val expected = if (case.isNull("expected")) null else case.getString("expected")
            assertEquals(expected, Protocol.negotiate(offered), "case $i")
        }
    }
}

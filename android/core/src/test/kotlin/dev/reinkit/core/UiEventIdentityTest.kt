package dev.reinkit.core

import com.google.gson.JsonParser
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class UiEventIdentityTest {
    @Test
    fun handleMissingOrNullPackageOnWindowEvents() {
        val event = JsonParser.parseString("""{"kind":"windows","package":null,"windowId":3,"uptimeMs":77}""").asJsonObject
        assertEquals(UiEventIdentity("windows", null, "3", "77"), UiEventIdentity.from(event))
        event.remove("package")
        assertNull(UiEventIdentity.from(event)?.origin)
        event.addProperty("kind", null as String?)
        assertNull(UiEventIdentity.from(event))
    }
}

package dev.reinkit.core

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class ControlChannelTest {
    private val cases =
        JsonParser
            .parseString(
                checkNotNull(javaClass.getResource("/control.json")).readText(),
            ).asJsonObject["calls"]
            .asJsonObject
    private val channel = ControlChannel("lab-01", "r1", listOf("video/avc"))

    private fun call(
        method: String,
        edit: JsonObject.() -> Unit = {},
    ): ControlChannel.Incoming {
        val body =
            JsonObject().apply {
                addProperty("jsonrpc", "2.0")
                addProperty("id", method)
                addProperty("method", method)
                add(
                    "params",
                    cases[method]
                        .asJsonArray[0]
                        .asJsonObject
                        .deepCopy()
                        .apply(edit),
                )
            }
        return channel.receive(body.toString())
    }

    private fun request(method: String) = (call(method) as ControlChannel.Dispatch).request

    private fun complete(req: Request) = channel.complete(req, cases[req.method].asJsonArray[1].asJsonObject)

    private fun reason(reply: ControlChannel.Incoming): String {
        val obj = JsonParser.parseString((reply as ControlChannel.Reply).text).asJsonObject
        return obj["error"].asJsonObject["data"].asJsonObject["code"].asString
    }

    @Test
    fun enforceNegotiationAndBinding() {
        assertEquals("TARGET_MISMATCH", reason(call("hello") { addProperty("targetId", "other") }))
        assertEquals("HELLO_REQUIRED", reason(call("session.open")))
        call("hello")
        assertEquals("SESSION_MISMATCH", reason(call("act")))
        val resume = request("session.resume")
        assertEquals("SESSION_BUSY", reason(call("session.open")))
        channel.reject(resume, "EXPIRED")
        complete(request("session.open"))
        assertEquals("RUNTIME_MISMATCH", reason(call("act") { addProperty("runtimeId", "other") }))
        assertEquals("SESSION_MISMATCH", reason(call("act") { addProperty("sessionId", "other") }))
        assertEquals("SESSION_BUSY", reason(call("session.resume")))
    }

    @Test
    fun independentWaitAndCancel() {
        call("hello")
        complete(request("session.open"))
        val wait = request("wait")
        assertEquals("DUPLICATE_REQUEST", reason(call("wait")))
        complete(request("cancel"))
        complete(wait)
        assertFailsWith<IllegalStateException> { complete(wait) }
        val inFlight = request("act")
        complete(request("session.close"))
        assertFailsWith<IllegalStateException> { complete(inFlight) }
        assertFailsWith<IllegalStateException> { call("act") }
    }
}

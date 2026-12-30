package dev.reinkit.core

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.EOFException
import java.util.Base64
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class WireTest {
    private fun fixture(name: String) = parse(checkNotNull(javaClass.getResource("/$name.json")).readText())

    private fun parse(text: String) = JsonParser.parseString(text).asJsonObject

    private fun request(
        method: String,
        params: JsonObject,
    ) = JsonObject()
        .apply {
            addProperty("jsonrpc", "2.0")
            addProperty("id", "q1")
            addProperty("method", method)
            add("params", params)
        }.toString()

    @Test
    fun orderedActions() {
        for (pair in fixture("control")["actionSequences"].asJsonArray) {
            val fields = pair.asJsonArray
            assertEquals(fields[1].takeUnless { it.isJsonNull }?.asLong, actionSequence(fields[0].asString))
        }
    }

    @Test
    fun playbackSourcesRoundTripWithoutChangingScope() {
        for (source in fixture("control")["playbackSources"].asJsonArray) {
            val params = source.asJsonObject
            params.addProperty("runtimeId", "r1")
            params.addProperty("sessionId", "s1")
            val req = Control.decode(request("media.open", params))
            assertEquals(Request("q1", "media.open", params), req)
            assertEquals(if (params["sourceId"].asString == "all") -1 else 10123, AudioProfile.source(params))
        }
    }

    @Test
    fun sharedRequestsAndResponses() {
        val cases = fixture("control")
        for ((method, pair) in cases["calls"].asJsonObject.entrySet()) {
            val params = pair.asJsonArray[0].asJsonObject
            val req = Control.decode(request(method, params))
            assertEquals(Request("q1", method, params), req)
            val result = pair.asJsonArray[1].asJsonObject
            val response =
                if (method ==
                    "hello"
                ) {
                    Control.hello(req, "lab-01", "r1", listOf("video/avc", "audio/mp4a-latm", "other"))
                } else {
                    Control.success(req, result)
                }
            assertEquals(result, parse(response)["result"])
            assertEquals("q1", parse(response)["id"].asString)
        }
        val event = cases["event"].asJsonObject
        assertEquals(event, parse(Control.event("r1", "s1", 1, "action.changed", event["params"].asJsonObject["data"].asJsonObject)))
    }

    @Test
    fun largeUiResponseIsOneSnapshotOrAnExplicitError() {
        val fixture = fixture("control")
        val params = fixture["calls"].asJsonObject["observe"].asJsonArray[0].asJsonObject
        val part = fixture.getAsJsonObject("uiChunk")
        val text = part.getAsJsonObject("params")["data"].asString.repeat(300000)
        val result = JsonObject().apply { addProperty("text", text) }
        val legacy = Control.decode(request("observe", params))
        assertEquals("RESPONSE_TOO_LARGE", assertFailsWith<Rejection> { Control.success(legacy, result) }.reason)
        params.addProperty("uiChunks", true)
        val req = Control.decode(request("observe", params))
        val joined = StringBuilder()
        var count = 0
        val marker =
            Control.success(req, result) { frame ->
                check(frame.toByteArray().size <= Control.MAX_BYTES)
                val data = parse(frame).getAsJsonObject("params")["data"].asString
                part.getAsJsonObject("params").addProperty("index", count++)
                part.getAsJsonObject("params").addProperty("data", data)
                assertEquals(part, parse(frame))
                joined.append(data.toByteArray().toString(Charsets.UTF_8))
            }
        check(count > 1)
        assertEquals(count, parse(marker).getAsJsonObject("result")["uiChunks"].asInt)
        assertEquals(result, parse(joined.toString())["result"])
    }

    @Test
    fun badInputs() {
        val cases = fixture("control")
        for (entry in cases["bad"].asJsonArray) {
            val method = entry.asJsonArray[0].asString
            val params = entry.asJsonArray[1].asJsonObject
            val error = assertFailsWith<RpcError> { Control.decode(request(method, params)) }
            assertEquals(-32602, error.code)
            assertEquals("q1", parse(Control.failure(error))["id"].asString)
        }
        for (entry in cases["invalid"].asJsonArray) {
            val error = assertFailsWith<RpcError> { Control.decode(entry.asJsonArray[0].asString) }
            assertEquals(entry.asJsonArray[1].asInt, error.code)
        }
        assertEquals(-32600, assertFailsWith<RpcError> { Control.decode("界".repeat(350000)) }.code)
    }

    @Test
    fun exactTargetAndVersion() {
        val params = fixture("control")["calls"].asJsonObject["hello"].asJsonArray[0].asJsonObject
        params["versions"].asJsonArray[0] = com.google.gson.JsonPrimitive("0.10")
        val req = Control.decode(request("hello", params))

        fun reason(target: String) =
            parse(Control.hello(req, target, "r1", emptyList()))["error"].asJsonObject["data"].asJsonObject["code"].asString
        assertEquals("TARGET_MISMATCH", reason("other"))
        assertEquals("INCOMPATIBLE_VERSION", reason("lab-01"))
    }

    private fun String.bytes() = chunked(2).map { it.toInt(16).toByte() }.toByteArray()

    @Test
    fun sharedFrames() {
        val cases = fixture("media")
        val video = TrackFormat.Video(720, 1600, "main", 4)
        val audio = TrackFormat.Audio(44100, 2, Base64.getDecoder().decode("EhA="))
        assertEquals(cases["track"], Media.header("v7", "device.monotonic", video))
        assertEquals(cases["audio"], Media.header("a1", "device.monotonic", audio))
        for (entry in cases["frames"].asJsonArray) {
            val f = entry.asJsonArray
            val kind = Track.valueOf(f[0].asString.uppercase())
            val frame = EncodedFrame(f[1].asLong, f[2].asString.toULong(), f[3].asBoolean, f[4].asBoolean, f[5].asString.bytes())
            val bytes = f[6].asString.bytes()
            assertContentEquals(bytes, Media.encode(kind, frame))
            val decoded = Media.decode(kind, bytes)
            assertEquals(frame, decoded.copy(data = frame.data))
            assertContentEquals(frame.data, decoded.data)
            assertFailsWith<IllegalArgumentException> { Media.encode(kind, frame.copy(data = ByteArray(kind.maxBytes + 1))) }
        }
        for (entry in cases["broken"].asJsonArray) {
            val f = entry.asJsonArray
            assertFailsWith<IllegalArgumentException> { Media.decode(Track.valueOf(f[0].asString.uppercase()), f[1].asString.bytes()) }
        }
    }

    @Test
    fun fdBoundaries() {
        val bytes = ByteArrayOutputStream()
        val output = DataOutputStream(bytes)
        Media.writeRecord(output, byteArrayOf(1, 2), 10)
        Media.writeRecord(output, byteArrayOf(3), 10)
        val input =
            DataInputStream(
                object : ByteArrayInputStream(bytes.toByteArray()) {
                    override fun read(
                        b: ByteArray,
                        off: Int,
                        len: Int,
                    ) = super.read(b, off, minOf(1, len))
                },
            )
        assertContentEquals(byteArrayOf(1, 2), Media.readRecord(input, 10))
        assertContentEquals(byteArrayOf(3), Media.readRecord(input, 10))
        assertFailsWith<IllegalArgumentException> { Media.readRecord(DataInputStream(bytes.toByteArray().inputStream()), 1) }
        assertFailsWith<EOFException> { Media.readRecord(DataInputStream(bytes.toByteArray().copyOf(5).inputStream()), 10) }
    }
}

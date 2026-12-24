package dev.reinkit.core

import com.google.gson.JsonParser
import java.util.Base64

/** Test-only peer. Only negotiation and codecs are real. Device results are deterministic fixtures. */
object InteropPeer {
    @JvmStatic
    fun main(args: Array<String>) {
        val fixtures = checkNotNull(javaClass.getResource("/control.json"))
        val calls = JsonParser.parseString(fixtures.readText()).asJsonObject["calls"].asJsonObject
        System.`in`.bufferedReader(Charsets.UTF_8).forEachLine { line ->
            val response =
                try {
                    val request = Control.decode(line)
                    when (request.method) {
                        "hello" -> Control.hello(request, "lab-01", "r1", listOf("video/avc", "audio/mp4a-latm"))
                        else -> Control.success(request, calls[request.method].asJsonArray[1].asJsonObject)
                    }
                } catch (e: RpcError) {
                    Control.failure(e)
                }
            println(response)
        }
        val frame = EncodedFrame(1, ULong.MAX_VALUE, true, false, byteArrayOf(0, 0, 0, 1, 0x65))
        println(Base64.getEncoder().encodeToString(Media.encode(Track.VIDEO, frame)))
    }
}

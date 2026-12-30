package dev.reinkit.core

import com.google.gson.GsonBuilder
import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.google.gson.JsonParseException
import com.google.gson.JsonPrimitive
import com.google.gson.Strictness

data class Request(
    val id: String,
    val method: String,
    val params: JsonObject,
)

class RpcError(
    val code: Int,
    message: String,
    val id: String? = null,
) : IllegalArgumentException(message)

/** Message boundaries and authentication belong to the transport. Never echo invalid user data. */
object Control {
    const val MAX_BYTES = 1_048_576
    const val PATH = "/v1/control"
    const val MEDIA_PATH = "/v1/media"
    const val BLOB_PATH = "/v1/blobs/"
    private val json = GsonBuilder().setStrictness(Strictness.STRICT).serializeNulls().create()

    fun decode(text: String): Request {
        if (text.length > MAX_BYTES || text.toByteArray().size > MAX_BYTES) throw RpcError(-32600, "Message too large")
        val raw =
            try {
                json.fromJson(text, JsonElement::class.java)
            } catch (_: JsonParseException) {
                throw RpcError(-32700, "Parse error")
            } ?: throw RpcError(-32700, "Parse error")
        if (!raw.isJsonObject) throw RpcError(-32600, "Invalid request")
        val obj = raw.asJsonObject
        val id = obj.get("id").stringOrNull()
        val method = obj.get("method").stringOrNull()
        if (id.isNullOrEmpty() ||
            method.isNullOrEmpty() ||
            obj.get("jsonrpc").stringOrNull() != "2.0" ||
            obj.keySet().any { it !in setOf("jsonrpc", "method", "params", "id") }
        ) {
            throw RpcError(-32600, "Invalid request", id?.takeIf { it.isNotEmpty() })
        }
        if (method !in Params.methods) throw RpcError(-32601, "Method not found", id)
        val params = obj["params"]
        if (params == null ||
            !params.isJsonObject ||
            !Params.valid(
                method,
                params.asJsonObject,
            )
        ) {
            throw RpcError(-32602, "Invalid params", id)
        }
        return Request(id, method, params.asJsonObject)
    }

    private fun encode(message: JsonObject): String {
        message.addProperty("jsonrpc", "2.0")
        val text = json.toJson(message)
        require(text.toByteArray().size <= MAX_BYTES)
        return text
    }

    fun success(
        request: Request,
        result: JsonObject,
        sendPart: ((String) -> Unit)? = null,
    ): String {
        val message =
            JsonObject().apply {
                addProperty("jsonrpc", "2.0")
                addProperty("id", request.id)
                add("result", result)
            }
        val text = json.toJson(message)
        if (text.toByteArray().size <= MAX_BYTES) return text
        if (sendPart == null || request.params["uiChunks"]?.asBoolean != true) throw Rejection("RESPONSE_TOO_LARGE")

        // Split a single serialized snapshot, never repeat a read. Allow for JSON escaping
        // (up to six bytes per UTF-16 unit), and keep surrogate pairs in the same message.
        var offset = 0
        var index = 0
        while (offset < text.length) {
            var end = offset + minOf(text.length - offset, MAX_BYTES / 7)
            if (end < text.length && text[end - 1].isHighSurrogate()) end--
            val part =
                JsonObject().apply {
                    addProperty("id", request.id)
                    addProperty("index", index++)
                    addProperty("data", text.substring(offset, end))
                }
            sendPart(
                encode(
                    JsonObject().apply {
                        addProperty("method", "ui.chunk")
                        add("params", part)
                    },
                ),
            )
            offset = end
        }
        message.add("result", JsonObject().apply { addProperty("uiChunks", index) })
        return encode(message)
    }

    fun failure(
        error: RpcError,
        reason: String? = null,
    ): String =
        encode(
            JsonObject().apply {
                addProperty("id", error.id)
                add(
                    "error",
                    JsonObject().apply {
                        addProperty("code", error.code)
                        addProperty("message", error.message)
                        if (reason != null) add("data", JsonObject().apply { addProperty("code", reason) })
                    },
                )
            },
        )

    fun event(
        runtimeId: String,
        sessionId: String,
        seq: Long,
        type: String,
        data: JsonObject,
    ): String {
        require(runtimeId.isNotEmpty() && sessionId.isNotEmpty() && type in Params.events && seq in 1..MAX_SAFE)
        return encode(
            JsonObject().apply {
                addProperty("method", "event")
                add(
                    "params",
                    JsonObject().apply {
                        addProperty("runtimeId", runtimeId)
                        addProperty("sessionId", sessionId)
                        addProperty("seq", seq)
                        addProperty("type", type)
                        add("data", data)
                    },
                )
            },
        )
    }

    /** Called after authenticating a deployment and binding it to a target. */
    fun hello(
        request: Request,
        targetId: String,
        runtimeId: String,
        mediaFormats: List<String>,
    ): String = negotiate(request, targetId, runtimeId, mediaFormats).text

    internal data class Handshake(
        val accepted: Boolean,
        val text: String,
    )

    internal fun negotiate(
        request: Request,
        targetId: String,
        runtimeId: String,
        mediaFormats: List<String>,
    ): Handshake {
        require(request.method == "hello" && targetId.isNotEmpty() && runtimeId.isNotEmpty())

        fun reject(reason: String) = Handshake(false, failure(RpcError(-32000, "Negotiation failed", request.id), reason))
        if (request.params["targetId"].asString != targetId) return reject("TARGET_MISMATCH")
        val version =
            Protocol.negotiate(
                request.params["versions"].asJsonArray.map { it.asString },
            ) ?: return reject("INCOMPATIBLE_VERSION")
        val offered =
            request.params["mediaFormats"]
                .asJsonArray
                .map { it.asString }
                .toSet()
        val reply =
            success(
                request,
                JsonObject().apply {
                    addProperty("targetId", targetId)
                    addProperty("runtimeId", runtimeId)
                    addProperty("version", version)
                    addProperty("maxMessageBytes", MAX_BYTES)
                    addProperty("uiChunks", true)
                    add("mediaFormats", json.toJsonTree(mediaFormats.distinct().filter { it in offered }))
                },
            )
        return Handshake(true, reply)
    }
}

private const val MAX_SAFE = 9_007_199_254_740_991L

private fun JsonElement?.stringOrNull(): String? = if (this != null && isJsonPrimitive && asJsonPrimitive.isString) asString else null

private object Params {
    val events =
        setOf(
            "action.changed",
            "observation.available",
            "control.revoked",
            "surface.changed",
            "capabilities.changed",
            "media.ended",
            "ui.changed",
            "app.changed",
            "transfer.changed",
            "device.changed",
            "diagnostics.changed",
        )
    private val permissions =
        setOf(
            "display.snapshot",
            "display.stream",
            "ui.observe",
            "control",
            "input.text",
            "audio.playback",
            "audio.microphone",
            "audio.output",
            "clipboard",
            "app.manage",
            "device.read",
            "device.manage",
            "network",
            "files",
            "diagnostics",
            "ime.manage",
        )
    private val bound = setOf("runtimeId", "sessionId")

    private fun JsonObject.only(vararg keys: String) = keySet().all { it in keys }

    private fun JsonObject.fields(vararg keys: String) = keySet().all { it in bound || it in keys }

    private fun JsonObject.id(name: String) = !get(name).stringOrNull().isNullOrEmpty()

    private fun JsonObject.list(
        name: String,
        allowed: Set<String>? = null,
    ): Boolean {
        val items = get(name) ?: return false
        return items.isJsonArray &&
            items.asJsonArray.all {
                val item = it.stringOrNull()
                !item.isNullOrEmpty() && (allowed == null || item in allowed)
            }
    }

    private fun JsonObject.number(
        name: String,
        min: Long = 0,
    ): Boolean {
        val n = get(name) ?: return false
        if (!n.isJsonPrimitive || !n.asJsonPrimitive.isNumber) return false
        val d = n.asDouble
        return d >= min && d <= MAX_SAFE && d % 1.0 == 0.0
    }

    private fun JsonObject.child(
        name: String,
        check: JsonObject.() -> Boolean,
    ): Boolean {
        val element = get(name) ?: return false
        return element.isJsonObject && element.asJsonObject.check()
    }

    private fun JsonObject.point() = only("x", "y") && number("x") && number("y")

    private fun JsonObject.ref() = only("ref") && id("ref")

    private fun JsonObject.action(): Boolean {
        val type = get("type").stringOrNull() ?: return false
        return when (type) {
            "tap" -> {
                only("type", "target") && child("target") { point() || ref() }
            }

            "activate" -> {
                only("type", "target") && child("target") { ref() }
            }

            "typeText" -> {
                only("type", "text") && get("text").stringOrNull() != null
            }

            "swipe" -> {
                only(
                    "type",
                    "start",
                    "end",
                    "durationMs",
                ) &&
                    child("start") { point() } &&
                    child("end") { point() } &&
                    number("durationMs", 1)
            }

            else -> {
                only("type", "version", "params") &&
                    type.indexOf('.', 1) in 1 until type.lastIndex &&
                    id("version") &&
                    child("params") { keySet().all { it.isNotEmpty() } }
            }
        }
    }

    private fun JsonObject.media() =
        when (get("capability").stringOrNull()) {
            "display.stream" -> fields("options", "capability", "surfaceId") && id("surfaceId")
            "audio.playback" -> fields("options", "capability", "sourceId") && id("sourceId")
            "audio.microphone" -> fields("options", "capability")
            else -> false
        }

    private val validators =
        mapOf<String, JsonObject.() -> Boolean>(
            "hello" to { only("targetId", "versions", "mediaFormats") && id("targetId") && list("versions") && list("mediaFormats") },
            "session.open" to
                { only("runtimeId", "permissions", "required") && id("runtimeId") && list("permissions", permissions) && list("required") },
            "session.resume" to { fields("resumeToken") && id("resumeToken") },
            "session.describe" to { fields() },
            "session.renew" to { fields() },
            "session.close" to { fields() },
            "control.acquire" to { fields() },
            "control.release" to { fields("controlEpoch") && number("controlEpoch", 1) },
            "observe" to
                {
                    fields("surfaceId", "include", "maxImageBytes", "compact", "uiChunks") &&
                        (!has("uiChunks") || get("uiChunks") == JsonPrimitive(true)) &&
                        id("surfaceId") &&
                        (!has("compact") || (get("compact").isJsonPrimitive && getAsJsonPrimitive("compact").isBoolean)) &&
                        (!has("include") || list("include", setOf("image", "nodes", "editor", "ime"))) &&
                        (!has("maxImageBytes") || number("maxImageBytes", 1))
                },
            "act" to
                {
                    fields("actionId", "observationId", "action", "expect", "controlEpoch") &&
                        id("actionId") &&
                        id("observationId") &&
                        number("controlEpoch", 1) &&
                        child("action") { action() } &&
                        (
                            !has(
                                "expect",
                            ) ||
                                child("expect") { only("type", "role") && get("type").stringOrNull() == "focused" && id("role") }
                        )
                },
            "wait" to { fields("actionId", "timeoutMs") && id("actionId") && number("timeoutMs") },
            "cancel" to { fields("actionId") && id("actionId") },
            "events.subscribe" to { fields("types", "afterSeq") && list("types", events) && (!has("afterSeq") || number("afterSeq")) },
            "events.ack" to { fields("seq") && number("seq") },
            "android.invoke" to {
                fields("operation", "params", "controlEpoch", "uiChunks") && id("operation") &&
                    child("params") { keySet().none { it.isEmpty() } } &&
                    (
                        !has("uiChunks") || (
                            get("uiChunks") == JsonPrimitive(true) &&
                                get("operation").asString in setOf("ui.tree", "ui.windows", "ui.find", "ui.wait", "ui.stable")
                        )
                    ) &&
                    (!has("controlEpoch") || number("controlEpoch", 1))
            },
            "media.configure" to { fields("streamId", "options") && id("streamId") && child("options") { keySet().none { it.isEmpty() } } },
            "media.open" to { media() && (!has("options") || child("options") { keySet().none { it.isEmpty() } }) },
            "media.close" to { fields("streamId") && id("streamId") },
            "media.requestKeyframe" to { fields("streamId") && id("streamId") },
            "blob.open" to { fields("blobId") && id("blobId") },
        )
    val methods = validators.keys

    fun valid(
        method: String,
        params: JsonObject,
    ): Boolean {
        if (method != "hello" && method != "session.open" && !bound.all { params.id(it) }) return false
        return validators.getValue(method)(params)
    }
}

package dev.reinkit.core

import com.google.gson.JsonObject

/**
 * One authenticated transport. Only guards protocol order and correlation.
 * Runtime handlers still own permissions, lease, resume verification and action deduplication.
 */
class ControlChannel(
    private val targetId: String,
    private val runtimeId: String,
    private val formats: List<String>,
) {
    sealed interface Incoming

    data class Reply(
        val text: String,
    ) : Incoming

    data class Dispatch(
        val request: Request,
    ) : Incoming

    private val pending = mutableMapOf<String, Request>()
    private var negotiated = false
    var negotiatedFormats: Set<String> = emptySet()
        private set
    private var sessionId: String? = null
    private var closed = false

    @Synchronized
    fun receive(text: String): Incoming {
        check(!closed)
        val req =
            try {
                Control.decode(text)
            } catch (error: RpcError) {
                return Reply(Control.failure(error))
            }

        fun reject(reason: String) = Reply(Control.failure(RpcError(-32000, "Request rejected", req.id), reason))
        if (req.id in pending) {
            // Do not resolve the first in-flight call with the duplicate's error.
            return Reply(Control.failure(RpcError(-32600, "Duplicate request id"), "DUPLICATE_REQUEST"))
        }
        if (!negotiated) {
            if (req.method != "hello") return reject("HELLO_REQUIRED")
            val result = Control.negotiate(req, targetId, runtimeId, formats)
            negotiated = result.accepted
            if (negotiated) {
                negotiatedFormats =
                    req.params["mediaFormats"]
                        .asJsonArray
                        .map { it.asString }
                        .intersect(formats.toSet())
            }
            return Reply(result.text)
        }
        if (pending.values.any { it.method == "session.close" }) return reject("SESSION_CLOSING")
        if (req.method == "hello") return reject("ALREADY_NEGOTIATED")
        if (req.params["runtimeId"].asString != runtimeId) return reject("RUNTIME_MISMATCH")
        if (req.method == "session.open" || req.method == "session.resume") {
            if (sessionId != null || pending.isNotEmpty()) return reject("SESSION_BUSY")
        } else {
            if (sessionId == null || req.params["sessionId"].asString != sessionId) return reject("SESSION_MISMATCH")
        }
        if (pending.size >= 128) return reject("TOO_MANY_REQUESTS")
        pending[req.id] = req
        return Dispatch(req)
    }

    @Synchronized
    fun complete(
        req: Request,
        result: JsonObject,
        sendPart: ((String) -> Unit)? = null,
    ): String {
        check(pending[req.id] === req)
        val reply = Control.success(req, result, sendPart)
        if (req.method == "session.open" || req.method == "session.resume") {
            require(result["runtimeId"]?.asString == runtimeId && result["targetId"]?.asString == targetId)
            val id = result["sessionId"]
            require(id != null && id.isJsonPrimitive && id.asJsonPrimitive.isString && id.asString.isNotEmpty())
            if (req.method == "session.resume") require(id == req.params["sessionId"])
            sessionId = id.asString
        }
        pending.remove(req.id)
        if (req.method == "session.close") close()
        return reply
    }

    @Synchronized
    fun reject(
        req: Request,
        reason: String,
    ): String {
        check(pending[req.id] === req)
        require(reason.isNotBlank())
        pending.remove(req.id)
        return Control.failure(RpcError(-32000, "Request rejected", req.id), reason)
    }

    @Synchronized
    fun close() {
        closed = true
        sessionId = null
        pending.clear()
    }
}

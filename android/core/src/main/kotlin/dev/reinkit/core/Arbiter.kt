package dev.reinkit.core

import com.google.gson.JsonObject
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

class Rejection(
    val reason: String,
) : RuntimeException(reason)

data class Surface(
    val id: String,
    val width: Int,
    val height: Int,
    val rotation: Int,
    val version: Long,
) {
    fun json() =
        JsonObject().apply {
            addProperty("surfaceId", id)
            addProperty("geometryVersion", version)
            addProperty("width", width)
            addProperty("height", height)
            addProperty("rotation", rotation)
        }
}

data class Viewpoint(
    val surface: Surface,
    val observedAt: Long,
    val refs: Set<String> = emptySet(),
    val id: String = UUID.randomUUID().toString(),
    val editorId: String? = null,
    val ime: ImeBinding? = null,
)

data class ImeBinding(
    val id: String,
    val windowId: Int,
)

/** Methods are serialized by the session owner. No Binder or I/O while mutating this state. */
class Arbiter {
    var owner: String? = null
        private set
    var epoch = 0L
        private set

    fun acquire(id: String): Long {
        if (owner != null && owner != id) throw Rejection("CONTROL_BUSY")
        if (owner == null) {
            owner = id
            epoch++
        }
        return epoch
    }

    fun holds(
        id: String,
        expected: Long,
    ) = owner == id && epoch == expected

    fun release(
        id: String,
        expected: Long,
    ) {
        if (!holds(id, expected)) throw Rejection("CONTROL_LOST")
        owner = null
    }
}

class ActionRecord(
    val id: String,
    private val fingerprint: ByteArray,
    private val onFinish: (ActionRecord, String) -> Unit,
) {
    private val started = System.nanoTime()
    val cancelled = AtomicBoolean()
    private val done = CountDownLatch(1)

    @Volatile private var result = receipt("accepted", null)

    fun same(value: ByteArray) = fingerprint.contentEquals(value)

    private fun receipt(
        status: String,
        code: String?,
    ) = JsonObject().apply {
        addProperty("actionId", id)
        addProperty("status", status)
        if (code != null) addProperty("code", code)
    }

    fun finish(
        status: String,
        code: String? = null,
        injected: Boolean? = null,
    ): JsonObject {
        if (done.count != 0L) {
            val terminal = receipt(status, code)
            terminal.addProperty("elapsedMs", TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started))
            if (injected != null) terminal.addProperty("injected", injected)
            result = terminal
            onFinish(this, status)
            done.countDown()
        }
        return result
    }

    fun current() = result

    fun waitFor(ms: Long): JsonObject {
        if (done.await(ms, TimeUnit.MILLISECONDS)) return result
        return receipt("accepted", "WAIT_TIMEOUT")
    }
}

// Only canonical decimal IDs opt into the rolling window. Arbitrary IDs keep
// their original lease-wide deduplication semantics.
internal fun actionSequence(id: String): Long? {
    if (!id.startsWith("rk.seq.") || id.length !in 8..23) return null
    val n = id.substring(7).toLongOrNull() ?: return null
    return n.takeIf { it in 1..9007199254740991L && id == "rk.seq.$it" }
}

/** Keep digests rather than retaining typed text or large gesture payloads for the whole lease. */
class ActionLedger(
    private val capacity: Int = 4096,
    private val freshnessMs: Long = 15000,
) {
    private val views = linkedMapOf<String, Viewpoint>()
    private val records = mutableMapOf<String, ActionRecord>()
    private val pending = linkedSetOf<ActionRecord>()
    private val completed = ArrayDeque<String>()
    private var retiredThrough = 0L

    private fun finished(
        record: ActionRecord,
        status: String,
    ) {
        pending.remove(record)
        if (status != "unknown" && actionSequence(record.id) != null) completed.addLast(record.id)
    }

    fun remember(view: Viewpoint) {
        views[view.id] = view
        if (views.size > 512) views.remove(views.keys.first())
    }

    fun clearViews() {
        views.clear()
        pending.forEach { it.cancelled.set(true) }
    }

    fun lookup(id: String) = records[id] ?: throw Rejection("ACTION_UNKNOWN")

    fun observe(
        id: String,
        now: Long,
    ): Viewpoint {
        val view = views[id] ?: throw Rejection("STALE_OBSERVATION")
        if (now - view.observedAt !in 0..freshnessMs) throw Rejection("STALE_OBSERVATION")
        return view
    }

    fun submit(
        params: JsonObject,
        start: (ActionRecord) -> Unit,
    ): JsonObject {
        val id = params["actionId"].asString
        // Epoch is checked only for new actions. A retry after resume is a query.
        val intent = JsonObject()
        for (key in listOf("action", "observationId", "expect")) params.get(key)?.let { intent.add(key, it) }
        val fingerprint = MessageDigest.getInstance("SHA-256").digest(canonical(intent).toByteArray())
        records[id]?.let {
            if (!it.same(fingerprint)) throw Rejection("ACTION_ID_CONFLICT")
            return it.current()
        }
        val sequence = actionSequence(id)
        if (sequence != null && sequence <= retiredThrough) throw Rejection("ACTION_EXPIRED")
        if (records.size >= capacity) {
            // Never forget a pending/unknown write. A retired sequence is sealed
            // even across control changes and explicit session resume.
            val oldest = completed.firstOrNull() ?: throw Rejection("ACTION_LIMIT")
            val floor = maxOf(retiredThrough, checkNotNull(actionSequence(oldest)))
            if (sequence != null && sequence <= floor) throw Rejection("ACTION_EXPIRED")
            retiredThrough = floor
            records.remove(completed.removeFirst())
        }
        val record = ActionRecord(id, fingerprint, ::finished)
        records[id] = record
        pending.add(record)
        try {
            start(record)
        } catch (e: Rejection) {
            record.finish("rejected", e.reason)
        }
        return record.current()
    }

    private fun canonical(
        value: com.google.gson.JsonElement,
        depth: Int = 0,
    ): String =
        when {
            depth > 32 -> {
                throw Rejection("INVALID_ARGUMENT")
            }

            value.isJsonArray -> {
                value.asJsonArray.joinToString(",", "[", "]") { canonical(it, depth + 1) }
            }

            value.isJsonObject -> {
                value.asJsonObject.entrySet().sortedBy { it.key }.joinToString(",", "{", "}") {
                    com.google.gson
                        .JsonPrimitive(it.key)
                        .toString() + ":" + canonical(it.value, depth + 1)
                }
            }

            else -> {
                value.toString()
            }
        }
}

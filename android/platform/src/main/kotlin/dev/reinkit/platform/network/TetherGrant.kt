package dev.reinkit.platform.network

import android.os.Handler
import android.os.IBinder
import android.os.Looper
import com.google.gson.JsonObject
import dev.reinkit.platform.obj
import dev.reinkit.platform.text
import java.util.UUID
import java.util.concurrent.atomic.AtomicLong

/** One short-lived invitation. The actual VPN additionally requires Android's prepare() grant. */
class TetherGrant private constructor(
    private val owner: IBinder,
    val socket: String,
    val dns: String,
) : IBinder.DeathRecipient {
    val id = UUID.randomUUID().toString()
    val sent = AtomicLong()
    val received = AtomicLong()
    private val timer = Runnable { synchronized(lock) { if (end == null) finish("consent_timeout") } }
    private val lease = Runnable { finish("host_timeout") }
    private var end: (() -> Unit)? = null
    private var connected = false

    override fun binderDied() = finish("runtime_died")

    fun attach(stop: () -> Unit) =
        synchronized(lock) {
            check(current === this && end == null && owner.isBinderAlive)
            end = stop
            handler.removeCallbacks(timer)
        }

    fun running() =
        synchronized(lock) {
            check(current === this)
            connected = true
        }

    fun finish(reason: String): Unit =
        synchronized(lock) {
            if (current === this) {
                current = null
                last = reason
                handler.removeCallbacks(timer)
                handler.removeCallbacks(lease)
                if (owner.isBinderAlive) owner.unlinkToDeath(this, 0)
                end?.invoke()
            }
        }

    companion object {
        private val handler = Handler(Looper.getMainLooper())
        private val lock = Any()
        private var current: TetherGrant? = null
        private var last = "idle"

        fun find(id: String?): TetherGrant? = synchronized(lock) { current?.takeIf { it.id == id } }

        fun prepare(
            owner: IBinder,
            p: JsonObject,
        ): JsonObject =
            synchronized(lock) {
                check(current == null)
                val socket = p.text("socket")
                require(socket.matches(Regex("reinkit-vpn-[a-f0-9]{32}")))
                val dns = p.text("dns", "8.8.8.8")
                val parts = dns.split('.')
                require(parts.size == 4 && parts.all { it.toIntOrNull() in 0..255 && it.toInt().toString() == it })
                val grant = TetherGrant(owner, socket, dns)
                owner.linkToDeath(grant, 0)
                current = grant
                handler.postDelayed(grant.timer, 120000)
                handler.postDelayed(grant.lease, 15000)
                obj("request" to grant.id)
            }

        fun renew(
            owner: IBinder,
            p: JsonObject,
        ): JsonObject =
            synchronized(lock) {
                current?.let {
                    check(it.owner == owner && it.socket == p.text("socket"))
                    handler.removeCallbacks(it.lease)
                    handler.postDelayed(it.lease, 15000)
                }
                status()
            }

        fun stop(
            owner: IBinder,
            p: JsonObject,
        ): JsonObject =
            synchronized(lock) {
                current?.let {
                    check(it.owner == owner && (!p.has("socket") || it.socket == p.text("socket")))
                    it.finish("stopped")
                }
                status()
            }

        fun status(): JsonObject =
            synchronized(lock) {
                val grant = current
                when {
                    grant == null -> obj("state" to "stopped", "reason" to last)
                    grant.connected -> obj("state" to "running", "sent" to grant.sent.get(), "received" to grant.received.get())
                    grant.end != null -> obj("state" to "connecting")
                    else -> obj("state" to "needsConsent")
                }
            }
    }
}

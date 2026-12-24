package dev.reinkit.shell

import android.os.Binder
import android.os.IBinder
import android.os.Process
import android.os.SystemClock
import android.util.Log
import com.google.gson.JsonObject
import dev.reinkit.ipc.IAppCapabilities
import dev.reinkit.ipc.IRuntimeBridge
import java.io.Closeable
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

internal class CompanionBridge(
    private val runtimeId: String,
    private val access: AndroidProvider?,
    private val allowInitialStart: Boolean,
) {
    private val worker = Executors.newSingleThreadScheduledExecutor()
    private var handle: Closeable? = null
    private val generation = AtomicLong()

    @Volatile private var failures = 0

    @Volatile private var retryAt = 0L

    @Volatile private var current: Registration? = null

    @Volatile private var state = "connecting"

    // Each invitation owns a different Binder. An expired invitation can never replace a live one.
    private inner class Registration(
        val uid: Int,
        val challenge: String,
    ) : IRuntimeBridge.Stub(),
        IBinder.DeathRecipient {
        val created = SystemClock.elapsedRealtime()
        val deadline = created + 5000

        @Volatile var remote: IAppCapabilities? = null
        var pid = 0
        var epoch = 0L
        private var sequence = 0L
        private var pending = false

        @Volatile var lastAck = 0L

        @Synchronized
        override fun registerProvider(
            challenge: String,
            provider: IAppCapabilities,
        ): Long {
            if (Binder.getCallingUid() != uid || challenge != this.challenge) throw SecurityException("Invalid registration")
            check(current === this && remote == null && SystemClock.elapsedRealtime() < deadline)
            pid = Binder.getCallingPid()
            epoch = generation.incrementAndGet()
            provider.asBinder().linkToDeath(this, 0)
            remote = BoundedPeer(provider)
            Log.i(TAG, "registered appUid=$uid appPid=$pid generation=$epoch")
            worker.execute { heartbeat() }
            return epoch
        }

        // Only one outstanding oneway probe per generation, even if Android freezes the app.
        private fun heartbeat() {
            if (current !== this) return
            val peer = remote ?: return
            if (!pending) {
                pending = true
                try {
                    peer.probe(epoch, runtimeId, ++sequence)
                } catch (e: android.os.RemoteException) {
                    Log.w(TAG, "probe failed: ${e.javaClass.simpleName}")
                    lose(this, "app_died")
                    return
                }
            }
            worker.schedule({ heartbeat() }, 2, TimeUnit.SECONDS)
        }

        override fun uiEvent(
            generation: Long,
            eventJson: String,
        ) {
            if (Binder.getCallingUid() == uid && current === this && generation == epoch && eventJson.length <= 64000) {
                onUiEvent?.invoke(eventJson)
            }
        }

        override fun acknowledge(
            generation: Long,
            runtimeId: String,
            sequence: Long,
        ) {
            // On one-way calls Binder supplies the UID, not a dependable calling PID.
            if (Binder.getCallingUid() != uid || runtimeId != this@CompanionBridge.runtimeId) return
            worker.execute {
                if (current === this && generation == epoch && pending && sequence == this.sequence) {
                    pending = false
                    if (lastAck == 0L) Log.i(TAG, "round trip confirmed generation=$epoch")
                    lastAck = SystemClock.elapsedRealtime()
                    if (lastAck - created >= 30000) failures = 0
                }
            }
        }

        override fun binderDied() {
            worker.execute { lose(this, "app_died") }
        }
    }

    @Volatile var onUiEvent: ((String) -> Unit)? = null
    val context get() = access?.context

    fun peer(): IAppCapabilities? = current?.takeIf { it.lastAck != 0L && SystemClock.elapsedRealtime() - it.lastAck <= 5000 }?.remote

    fun start() {
        worker.execute { connect() }
    }

    private fun connect() {
        retryAt = 0
        if (access == null) {
            state = "bootstrap_unavailable"
            return
        }
        try {
            val uid = access.verify(allowStopped = allowInitialStart && generation.get() == 0L && failures == 0)
            val registration = Registration(uid, UUID.randomUUID().toString())
            state = "connecting"
            current = registration
            handle = access.attach(registration, registration.challenge)
            worker.schedule({
                synchronized(registration) {
                    if (current === registration && registration.remote == null) lose(registration, "registration_timeout")
                }
            }, 5, TimeUnit.SECONDS)
        } catch (_: AndroidProvider.Missing) {
            // An optional install can wait on the phone indefinitely. Absence
            // is not a failed attachment or a reason to exhaust the retry budget.
            current = null
            state = "app_missing"
            val delay = if (generation.get() == 0L) 3L else 15L
            retryAt = SystemClock.elapsedRealtime() + TimeUnit.SECONDS.toMillis(delay)
            worker.schedule({ connect() }, delay, TimeUnit.SECONDS)
        } catch (_: AndroidProvider.SignerUnavailable) {
            state = "signer_unavailable"
            Log.w(TAG, "Unable to verify the Shell and Companion signing identities")
        } catch (_: AndroidProvider.SignerMismatch) {
            state = "signer_mismatch"
            Log.w(TAG, "Shell and Companion signing identities differ")
        } catch (e: AndroidProvider.VersionMismatch) {
            state = "version_mismatch"
            Log.w(TAG, "Companion version mismatch. Deploy a matching pair")
        } catch (e: AndroidProvider.Stopped) {
            current = null
            state = "app_stopped"
            Log.i(TAG, "Companion explicitly stopped. Waiting for the next authorized start")
        } catch (e: Exception) {
            Log.w(TAG, "bootstrap failed", e)
            current = null
            retry("bootstrap_failed")
        }
    }

    private fun lose(
        reg: Registration,
        reason: String,
    ) {
        if (current !== reg) return
        current = null
        Log.i(TAG, "$reason generation=${reg.epoch}")
        try {
            handle?.close()
        } catch (e: Exception) {
            Log.w(TAG, "provider release failed", e)
        }
        handle = null
        retry(reason)
    }

    private fun retry(reason: String) {
        state = reason
        if (failures >= 6) {
            state = "retry_exhausted"
            Log.w(TAG, "Retry budget exhausted. Waiting for authorized restart")
            return
        }
        val delay = 1L shl failures
        failures++
        retryAt = SystemClock.elapsedRealtime() + TimeUnit.SECONDS.toMillis(delay)
        worker.schedule({ connect() }, delay, TimeUnit.SECONDS)
    }

    fun describe(): JsonObject {
        val reg = current
        val ack = reg?.lastAck ?: 0L
        val reason =
            when {
                reg == null -> state
                ack == 0L && SystemClock.elapsedRealtime() < reg.deadline -> "connecting"
                ack == 0L || SystemClock.elapsedRealtime() - ack > 5000 -> "heartbeat_timeout"
                else -> null
            }
        val details =
            JsonObject().apply {
                addProperty("shellPid", Process.myPid())
                addProperty("shellUid", Process.myUid())
                addProperty("retries", failures)
                val next = retryAt
                if (next > 0) addProperty("retryAfterMs", (next - SystemClock.elapsedRealtime()).coerceAtLeast(0))
                if (ack != 0L) addProperty("heartbeatAgeMs", SystemClock.elapsedRealtime() - ack)
                if (reg != null && reason == null) {
                    addProperty("appUid", reg.uid)
                    addProperty("appPid", reg.pid)
                    addProperty("generation", reg.epoch)
                    addProperty("echoedRuntimeId", runtimeId)
                }
            }
        return JsonObject().apply {
            addProperty("state", if (reason == null) "ready" else "unavailable")
            if (reason != null) addProperty("reason", reason)
            add("constraints", details)
        }
    }

    companion object {
        private const val TAG = "ReinKitBridge"
    }
}

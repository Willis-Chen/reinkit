package dev.reinkit.companion.audio

import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.ParcelFileDescriptor
import org.json.JSONObject
import java.util.UUID

internal const val MIC = "audio.microphone"
internal const val PLAYBACK = "audio.playback"

/** A single-use user decision is scoped to one runtime Binder, one source, and one recorder. */
internal class AudioGrant private constructor(
    val capability: String,
    val uid: Int,
    private val owner: IBinder,
) : IBinder.DeathRecipient {
    val id: String = UUID.randomUUID().toString()
    private var service: CaptureService? = null
    private var capture: PcmCapture? = null
    private val timeout =
        Runnable {
            synchronized(lock) { if (capture?.started != true) end("consent_timeout") }
        }

    override fun binderDied() = end("runtime_died")

    fun end(reason: String): Unit =
        synchronized(lock) {
            if (grants[capability] === this) {
                grants.remove(capability)
                lastReason[capability] = reason
                main.removeCallbacks(timeout)
                if (owner.isBinderAlive) owner.unlinkToDeath(this, 0)
                capture?.stop()
                service?.stopSelf()
            }
        }

    fun attach(target: CaptureService) =
        synchronized(lock) {
            check(grants[capability] === this && service == null && owner.isBinderAlive)
            service = target
            main.removeCallbacks(timeout)
            main.postDelayed(timeout, 45000)
        }

    companion object {
        private val lock = Any()
        private val main = Handler(Looper.getMainLooper())
        private val grants = mutableMapOf<String, AudioGrant>()
        private val lastReason = mutableMapOf<String, String>()

        fun request(
            capability: String,
            uid: Int,
            owner: IBinder,
        ): String =
            synchronized(lock) {
                require(
                    (capability == MIC && uid == -1) ||
                        (capability == PLAYBACK && uid >= -1 && Build.VERSION.SDK_INT >= 29),
                )
                check(capability !in grants) { "Consent pending or busy" }
                val grant = AudioGrant(capability, uid, owner)
                owner.linkToDeath(grant, 0)
                grants[capability] = grant
                main.postDelayed(grant.timeout, 120000)
                grant.id
            }

        fun find(id: String?): AudioGrant? =
            synchronized(lock) {
                grants.values.singleOrNull { it.id == id }
            }

        fun status(): JSONObject =
            synchronized(lock) {
                val result = JSONObject()
                for (capability in listOf(MIC, PLAYBACK)) {
                    val grant = grants[capability]
                    val detail = JSONObject()
                    if (capability == PLAYBACK && Build.VERSION.SDK_INT < 29) {
                        detail.put("state", "unsupported").put("reason", "api_below_29")
                    } else if (grant == null) {
                        detail.put("state", "needsConsent").put("reason", lastReason[capability] ?: "user_consent")
                    } else if (grant.service == null) {
                        detail.put("state", "needsConsent").put("reason", "pending")
                    } else {
                        val health = grant.capture?.health() ?: JSONObject().put("phase", "armed")
                        if (capability == PLAYBACK) {
                            health.put("sourceId", if (grant.uid == -1) "all" else "uid:${grant.uid}")
                        }
                        detail.put("state", "ready").put("constraints", health)
                    }
                    result.put(capability, detail)
                }
                result
            }

        fun open(
            owner: IBinder,
            handle: String,
            capability: String,
            uid: Int,
            sampleRate: Int,
            channels: Int,
            output: ParcelFileDescriptor,
        ) = synchronized(lock) {
            val grant = checkNotNull(grants[capability]) { "Consent required" }
            check(grant.uid == uid && grant.owner == owner && grant.capture == null)
            val target = checkNotNull(grant.service)
            val capture = PcmCapture(handle, grant, target, sampleRate, channels, output)
            grant.capture = capture
            main.removeCallbacks(grant.timeout)
            main.postDelayed(grant.timeout, 10000)
        }

        fun start(
            owner: IBinder,
            handle: String,
        ) = synchronized(lock) {
            val grant = grants.values.single { it.owner == owner && it.capture?.handle == handle }
            main.removeCallbacks(grant.timeout)
            checkNotNull(grant.capture).start()
        }

        fun stop(
            owner: IBinder,
            handle: String,
        ) = synchronized(lock) {
            grants.values
                .firstOrNull {
                    it.owner == owner && (it.capture?.handle == handle || it.capability == handle)
                }?.end("stopped")
            Unit
        }
    }
}

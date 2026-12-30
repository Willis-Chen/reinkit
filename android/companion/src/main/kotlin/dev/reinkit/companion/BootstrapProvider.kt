package dev.reinkit.companion

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.net.Uri
import android.os.Binder
import android.os.Bundle
import android.os.IBinder
import android.os.ParcelFileDescriptor
import android.os.Process
import android.util.Log
import dev.reinkit.ipc.Bootstrap
import dev.reinkit.ipc.IAppCapabilities
import dev.reinkit.ipc.IRuntimeBridge
import java.util.concurrent.Executors

class BootstrapProvider : ContentProvider() {
    private val worker = Executors.newSingleThreadExecutor()

    @Volatile private var current: Link? = null

    override fun onCreate(): Boolean {
        instance = this
        return true
    }

    override fun call(
        method: String,
        arg: String?,
        extras: Bundle?,
    ): Bundle {
        checkShell()
        require(method == Bootstrap.ATTACH)
        val binder = requireNotNull(extras?.getBinder(Bootstrap.HANDLE))
        val challenge = requireNotNull(extras?.getString(Bootstrap.CHALLENGE))
        // Complete registration outside the incoming Binder transaction.
        worker.execute {
            val next = Link(binder)
            try {
                binder.linkToDeath(next, 0)
                next.generation = next.runtime.registerProvider(challenge, next)
                current?.detach()
                current = next
                Log.i(TAG, "registered generation=${next.generation} pid=${Process.myPid()}")
            } catch (e: Exception) {
                next.detach()
                Log.w(TAG, "registration failed: ${e.javaClass.simpleName}")
            }
        }
        return Bundle.EMPTY
    }

    private inner class Link(
        private val remote: IBinder,
    ) : IAppCapabilities.Stub(),
        IBinder.DeathRecipient {
        val runtime = IRuntimeBridge.Stub.asInterface(remote)

        @Volatile var generation = 0L

        private fun authorized() {
            checkShell()
            check(current === this && generation > 0)
        }

        override fun ui(
            operation: String,
            params: String,
        ): String {
            authorized()
            return dev.reinkit.companion.ui.AppUi
                .invoke(requireNotNull(context), operation, params)
        }

        override fun readUi(
            operation: String,
            params: String,
        ): ParcelFileDescriptor {
            require(operation == "ui.tree" || operation == "ui.windows")
            // Keep the authorized invocation synchronous. Only its completed JSON crosses the pipe.
            val bytes = ui(operation, params).toByteArray()
            return openPipeHelper(Uri.EMPTY, "application/json", null, bytes) { output, _, _, _, data ->
                try {
                    ParcelFileDescriptor.AutoCloseOutputStream(output).use { it.write(data) }
                } catch (e: java.io.IOException) {
                    Log.w(TAG, "UI pipe closed: ${e.javaClass.simpleName}")
                }
            }
        }

        override fun platform(
            operation: String,
            params: String,
        ): String {
            authorized()
            val token = Binder.clearCallingIdentity()
            try {
                val app = requireNotNull(context)
                val args =
                    com.google.gson.JsonParser
                        .parseString(params)
                        .asJsonObject
                return when {
                    operation == "device.resources" -> {
                        dev.reinkit.platform.DeviceInfo
                            .resources(app)
                    }

                    operation == "device.power" -> {
                        dev.reinkit.platform.DeviceInfo
                            .power(app)
                    }

                    operation == "device.sensors" -> {
                        dev.reinkit.platform.DeviceInfo
                            .sensors(app)
                    }

                    operation == "device.sim" -> {
                        dev.reinkit.platform.DeviceInfo
                            .sim(app)
                    }

                    operation.startsWith("network.") -> {
                        dev.reinkit.platform.network.NetworkOps
                            .invoke(app, operation, args, remote)
                    }

                    else -> {
                        throw UnsupportedOperationException()
                    }
                }.toString()
            } finally {
                Binder.restoreCallingIdentity(token)
            }
        }

        override fun audio(): dev.reinkit.ipc.IAudioBridge {
            authorized()
            return dev.reinkit.companion.audio
                .AudioBridge(requireNotNull(context), remote) { current === this }
        }

        override fun probe(
            generation: Long,
            runtimeId: String,
            sequence: Long,
        ) {
            checkShell()
            // A first probe can arrive before registerProvider returns. Serialize it with publication.
            worker.execute {
                if (current === this && this.generation == generation) {
                    try {
                        runtime.acknowledge(generation, runtimeId, sequence)
                    } catch (e: android.os.RemoteException) {
                        Log.i(TAG, "probe peer lost: ${e.javaClass.simpleName}")
                    }
                }
            }
        }

        fun detach() {
            remote.unlinkToDeath(this, 0)
        }

        override fun binderDied() {
            worker.execute {
                if (current === this) {
                    current = null
                    Log.i(TAG, "shell died generation=$generation pid=${Process.myPid()}")
                }
            }
        }
    }

    private fun checkShell() {
        if (Binder.getCallingUid() != Bootstrap.SHELL_UID) throw SecurityException("Shell required")
    }

    override fun query(
        uri: Uri,
        projection: Array<out String>?,
        selection: String?,
        selectionArgs: Array<out String>?,
        sortOrder: String?,
    ): Cursor? = null

    override fun getType(uri: Uri): String? = null

    override fun insert(
        uri: Uri,
        values: ContentValues?,
    ): Uri? = throw UnsupportedOperationException()

    override fun delete(
        uri: Uri,
        selection: String?,
        selectionArgs: Array<out String>?,
    ) = throw UnsupportedOperationException()

    override fun update(
        uri: Uri,
        values: ContentValues?,
        selection: String?,
        selectionArgs: Array<out String>?,
    ) = throw UnsupportedOperationException()

    companion object {
        @Volatile private var instance: BootstrapProvider? = null

        fun uiEvent(json: String) {
            val link = instance?.current ?: return
            if (json.length > 64000) return
            try {
                link.runtime.uiEvent(link.generation, json)
            } catch (e: android.os.RemoteException) {
                Log.i(TAG, "Event peer lost: ${e.javaClass.simpleName}")
            }
        }

        private const val TAG = "ReinKitCompanion"
    }
}

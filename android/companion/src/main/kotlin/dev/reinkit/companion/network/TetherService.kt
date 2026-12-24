package dev.reinkit.companion.network

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.LocalSocket
import android.net.LocalSocketAddress
import android.net.VpnService
import android.os.Build
import android.os.ParcelFileDescriptor
import android.system.Os
import android.system.OsConstants
import android.system.StructPollfd
import dev.reinkit.ipc.Bootstrap
import dev.reinkit.platform.network.TetherGrant
import java.io.DataInputStream
import java.io.IOException
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

/** Carries IPv4 packets over a dedicated, temporary ADB reverse socket to a local gnirehtet relay. */
class TetherService : VpnService() {
    private var grant: TetherGrant? = null
    private val active = AtomicBoolean(false)
    private val socket = LocalSocket()

    override fun onStartCommand(
        intent: Intent?,
        flags: Int,
        startId: Int,
    ): Int {
        val request = TetherGrant.find(intent?.getStringExtra("request"))
        if (intent == null || request == null) {
            if (grant == null) stopSelf(startId)
            return START_NOT_STICKY
        }
        if (intent.action == "stop") {
            request.finish("user_stopped")
            return START_NOT_STICKY
        }
        grant = request
        try {
            val stop =
                PendingIntent.getService(
                    this,
                    810,
                    Intent(this, javaClass).setAction("stop").putExtra("request", request.id),
                    PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
                )
            val manager = checkNotNull(getSystemService(NotificationManager::class.java))
            manager.createNotificationChannel(NotificationChannel("tether", "ReinKit 网络共享", NotificationManager.IMPORTANCE_LOW))
            val notification =
                Notification
                    .Builder(this, "tether")
                    .setSmallIcon(android.R.drawable.stat_sys_upload)
                    .setContentTitle("ReinKit · 通过电脑上网")
                    .setContentText("点按断开 VPN")
                    .setContentIntent(stop)
                    .setOngoing(true)
                    .build()
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(810, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SYSTEM_EXEMPTED)
            } else {
                startForeground(810, notification)
            }
            active.set(true)
            request.attach {
                active.set(false)
                stopSelf()
            }
            thread(name = "reinkit-tether") {
                try {
                    relay(request)
                } catch (e: Exception) {
                    request.finish("relay_${e.javaClass.simpleName}")
                } finally {
                    request.finish("relay_closed")
                }
            }
        } catch (e: RuntimeException) {
            request.finish("tether_${e.javaClass.simpleName}")
            stopSelf(startId)
        }
        return START_NOT_STICKY
    }

    override fun onRevoke() {
        grant?.finish("revoked")
        super.onRevoke()
    }

    override fun onDestroy() {
        grant?.finish("destroyed")
        active.set(false)
        try {
            socket.close()
        } catch (e: IOException) {
            android.util.Log.d("ReinKitNetwork", "Relay already closed")
        }
        super.onDestroy()
    }

    private fun relay(request: TetherGrant) {
        socket.connect(LocalSocketAddress(request.socket, LocalSocketAddress.Namespace.ABSTRACT))
        check(socket.peerCredentials.uid == Bootstrap.SHELL_UID)
        socket.soTimeout = 5000
        val input = DataInputStream(socket.inputStream)
        input.readInt() // relay-assigned client number
        socket.soTimeout = 0
        check(active.get() && prepare(this) == null)
        val descriptor =
            Builder()
                .setSession("ReinKit USB")
                .setMtu(MTU)
                .addAddress("10.0.0.2", 32)
                .addRoute("0.0.0.0", 0)
                .addDnsServer(request.dns)
                .setBlocking(true)
                .establish()
        checkNotNull(descriptor).use { vpn ->
            request.running()
            thread(name = "reinkit-vpn-out") {
                try {
                    writeToRelay(vpn, request)
                } catch (e: Exception) {
                    request.finish("outbound_${e.javaClass.simpleName}")
                }
            }
            val bytes = ByteArray(MTU)
            while (active.get()) {
                input.readFully(bytes, 0, 4)
                val size = ((bytes[2].toInt() and 255) shl 8) or (bytes[3].toInt() and 255)
                check(bytes[0].toInt() ushr 4 == 4 && size in 20..MTU)
                input.readFully(bytes, 4, size - 4)
                check(Os.write(vpn.fileDescriptor, bytes, 0, size) == size)
                request.received.incrementAndGet()
            }
        }
    }

    private fun writeToRelay(
        vpn: ParcelFileDescriptor,
        request: TetherGrant,
    ) {
        val poll =
            StructPollfd().apply {
                fd = vpn.fileDescriptor
                events = OsConstants.POLLIN.toShort()
            }
        val bytes = ByteArray(MTU)
        val output = socket.outputStream
        while (active.get()) {
            if (Os.poll(arrayOf(poll), 500) == 0) continue
            val size = Os.read(vpn.fileDescriptor, bytes, 0, bytes.size)
            // Android can emit IPv6 link-local discovery even with only an IPv4 route.
            // The relay frames by IPv4 totalLength. One IPv6 packet corrupts the entire stream.
            if (size < 20 || (bytes[0].toInt() ushr 4) != 4) continue
            check(size == ((bytes[2].toInt() and 255) shl 8) + (bytes[3].toInt() and 255))
            output.write(bytes, 0, size)
            request.sent.incrementAndGet()
        }
    }

    companion object {
        private const val MTU = 16384
    }
}

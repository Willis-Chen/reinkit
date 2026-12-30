package dev.reinkit.shell

import android.net.LocalServerSocket
import android.net.LocalSocket
import android.util.Log
import dev.reinkit.core.Control
import dev.reinkit.core.Rejection
import dev.reinkit.ipc.Bootstrap
import dev.reinkit.shell.media.Sink
import org.java_websocket.WebSocket
import org.java_websocket.WebSocketAdapter
import org.java_websocket.WebSocketImpl
import org.java_websocket.drafts.Draft
import org.java_websocket.drafts.Draft_6455
import org.java_websocket.exceptions.InvalidDataException
import org.java_websocket.handshake.ClientHandshake
import org.java_websocket.handshake.Handshakedata
import org.java_websocket.handshake.ServerHandshakeBuilder
import java.net.InetSocketAddress
import java.nio.ByteBuffer
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import kotlin.concurrent.thread

private const val MAX_CLIENTS = 24

internal class ControlServer(
    target: String,
    runtimeId: String,
    private val token: String,
    bridge: CompanionBridge,
) {
    private val sessions = Sessions(target, runtimeId, bridge)
    private val slots = Semaphore(MAX_CLIENTS)
    private val clients = idleWorkerPool(MAX_CLIENTS, MAX_CLIENTS)

    fun serve(listener: LocalServerSocket) {
        while (true) {
            val socket = listener.accept()
            if (!slots.tryAcquire()) {
                socket.close()
                continue
            }
            clients.execute {
                try {
                    socket.use { if (it.peerCredentials.uid == Bootstrap.SHELL_UID) handle(it) }
                } catch (e: Exception) {
                    Log.w("ReinKitRuntime", "socket closed: ${e.javaClass.simpleName}")
                } finally {
                    slots.release()
                }
            }
        }
    }

    private fun handle(socket: LocalSocket) {
        val peer = Peer(socket)
        val draft: Draft = Draft_6455(emptyList(), Control.MAX_BYTES)
        val ws = WebSocketImpl(peer, listOf(draft))
        peer.webSocket = ws
        socket.soTimeout = 10000
        val writer =
            thread(name = "reinkit-writer", isDaemon = true) {
                try {
                    while (!Thread.currentThread().isInterrupted) {
                        val frame = ws.outQueue.take()
                        val bytes = ByteArray(frame.remaining())
                        frame.get(bytes)
                        socket.outputStream.write(bytes)
                        peer.written(bytes.size)
                        if (ws.isFlushAndClose && ws.outQueue.isEmpty()) break
                    }
                } catch (e: InterruptedException) {
                    Thread.currentThread().interrupt()
                } catch (e: java.io.IOException) {
                    Log.d("ReinKitRuntime", "Writer disconnected: ${e.javaClass.simpleName}")
                } finally {
                    peer.end()
                }
            }
        val buffer = ByteArray(8192)
        try {
            while (!ws.isClosed && !ws.isClosing && !ws.isFlushAndClose) {
                val size = socket.inputStream.read(buffer)
                if (size < 0) break
                ws.decode(ByteBuffer.wrap(buffer, 0, size))
            }
        } finally {
            peer.disconnect()
            writer.interrupt()
        }
    }

    private inner class Peer(
        private val socket: LocalSocket,
    ) : WebSocketAdapter(),
        Sink {
        lateinit var webSocket: WebSocketImpl
        val pending = AtomicLong()
        private var connection: Sessions.Connection? = null
        private var release: (() -> Unit)? = null
        private var ticket: String? = null
        private var screenshot: ByteArray? = null

        fun disconnect() {
            connection?.close()
            release?.invoke()
        }

        override fun end() {
            try {
                socket.shutdownInput()
            } catch (e: java.io.IOException) {
                Log.d("ReinKitRuntime", "Peer closed")
            }
        }

        private val drained = Semaphore(0)

        fun written(size: Int) {
            pending.updateAndGet { (it - size).coerceAtLeast(0) }
            if (drained.availablePermits() == 0) drained.release()
        }

        // Only a large UI read may wait for its own frames to drain. Keep the normal
        // queue bound and fail the request if the peer stops reading.
        private fun sendPart(text: String) {
            while (pending.get() > 2 * 1024 * 1024) {
                if (!drained.tryAcquire(2, TimeUnit.SECONDS)) throw Rejection("UI_TRANSFER_TIMEOUT")
            }
            if (!send(text)) throw Rejection("UI_TRANSFER_FAILED")
        }

        @Synchronized override fun send(text: String): Boolean {
            if (!webSocket.isOpen) return false
            if (webSocket.outQueue.size >= 128 || pending.get() > 4 * 1024 * 1024) {
                end()
                return false
            }
            pending.addAndGet(text.toByteArray().size.toLong())
            return try {
                webSocket.send(text)
                true
            } catch (e: org.java_websocket.exceptions.WebsocketNotConnectedException) {
                false
            }
        }

        @Synchronized override fun offer(bytes: ByteArray): Boolean {
            if (!webSocket.isOpen || webSocket.outQueue.size >= 12 || pending.get() + bytes.size > 10 * 1024 * 1024) return false
            pending.addAndGet(bytes.size.toLong())
            return try {
                webSocket.send(bytes)
                true
            } catch (e: org.java_websocket.exceptions.WebsocketNotConnectedException) {
                false
            }
        }

        override fun onWebsocketHandshakeReceivedAsServer(
            ws: WebSocket,
            draft: Draft,
            request: ClientHandshake,
        ): ServerHandshakeBuilder {
            val auth = request.getFieldValue("Authorization")
            if (request.hasFieldValue("Origin") || !auth.startsWith("Bearer ")) throw InvalidDataException(1008, "Unauthorized")
            when (request.resourceDescriptor) {
                Control.PATH -> {
                    if (auth != "Bearer $token") throw InvalidDataException(1008, "Unauthorized")
                }

                Control.MEDIA_PATH -> {
                    ticket = auth.removePrefix("Bearer ")
                }

                else -> {
                    screenshot =
                        sessions.claimScreenshot(request.resourceDescriptor, auth.removePrefix("Bearer "))
                            ?: throw InvalidDataException(1008, "Unknown endpoint")
                }
            }
            return super.onWebsocketHandshakeReceivedAsServer(ws, draft, request)
        }

        override fun onWebsocketMessage(
            ws: WebSocket,
            text: String,
        ) {
            connection?.receive(text) ?: ws.close(1008)
        }

        override fun onWebsocketMessage(
            ws: WebSocket,
            bytes: ByteBuffer,
        ) {
            ws.close(1003)
        }

        override fun onWebsocketOpen(
            ws: WebSocket,
            header: Handshakedata,
        ) {
            screenshot?.let {
                screenshot = null
                ws.send(it)
                return
            }
            val grant = ticket
            if (grant == null) {
                socket.soTimeout = 25000
                connection = sessions.Connection(::sendPart) { send(it) }
            } else {
                socket.soTimeout = 0
                release = sessions.media.claim(grant, this)
                if (release == null) ws.close(1008)
            }
        }

        override fun onWebsocketClose(
            ws: WebSocket,
            code: Int,
            reason: String,
            remote: Boolean,
        ) = Unit

        override fun onWebsocketClosing(
            ws: WebSocket,
            code: Int,
            reason: String,
            remote: Boolean,
        ) = Unit

        override fun onWebsocketCloseInitiated(
            ws: WebSocket,
            code: Int,
            reason: String,
        ) = Unit

        override fun onWebsocketError(
            ws: WebSocket?,
            error: Exception,
        ) {
            Log.w("ReinKitRuntime", "WebSocket: ${error.javaClass.simpleName}")
        }

        override fun onWriteDemand(ws: WebSocket) = Unit

        override fun getLocalSocketAddress(ws: WebSocket): InetSocketAddress? = null

        override fun getRemoteSocketAddress(ws: WebSocket): InetSocketAddress? = null
    }
}

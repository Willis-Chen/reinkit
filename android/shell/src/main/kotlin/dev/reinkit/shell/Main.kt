package dev.reinkit.shell

import android.net.LocalServerSocket
import android.os.Build
import android.os.Looper
import android.os.Process
import android.util.Log
import dev.reinkit.core.Protocol
import dev.reinkit.ipc.Bootstrap
import java.io.File
import java.io.RandomAccessFile
import java.util.UUID
import kotlin.concurrent.thread

object Main {
    // app_process loads a DEX directly, bypassing the package installer.
    private fun checkEnvironment(
        uid: Int,
        sdk: Int,
    ) {
        check(uid == Bootstrap.SHELL_UID && sdk >= 26)
    }

    @JvmStatic
    @Suppress("DEPRECATION")
    fun main(args: Array<String>) {
        if (args.contentEquals(arrayOf("--protocol-versions"))) {
            println(Protocol.versions.joinToString(","))
            return
        }
        require(
            args.size == 2 && args[0] in setOf("--serve", "--recover") && args[1].isNotBlank(),
        ) { "Expected --serve or --recover with TARGET" }
        checkEnvironment(Process.myUid(), Build.VERSION.SDK_INT)
        val home = File("/data/local/tmp/reinkit")
        RandomAccessFile(File(home, "runtime.lock"), "rw").use { file ->
            val lock = file.channel.tryLock()
            if (lock == null) {
                println("already running")
                return
            }
            lock.use {
                // Only the lock owner can invalidate a previous process's state or abandoned staging files.
                java.nio.file.Files
                    .deleteIfExists(File(home, "state").toPath())
                dev.reinkit.shell.files
                    .cleanupStaging(home)
                Looper.prepareMainLooper()
                val runtimeId = UUID.randomUUID().toString()
                val bridge = CompanionBridge(runtimeId, AndroidProvider.create(), allowInitialStart = args[0] == "--serve")
                val name = "dev.reinkit.$runtimeId"
                val token = UUID.randomUUID().toString() + UUID.randomUUID().toString()
                val server = ControlServer(args[1], runtimeId, token, bridge)
                val listener = LocalServerSocket(name)
                try {
                    // Published atomically under the private shell directory (umask 077).
                    val temp = File(home, "state.new")
                    temp.writeText("${Process.myPid()}\n$name\n$token\n")
                    check(temp.renameTo(File(home, "state")))
                    Log.i("ReinKitRuntime", "start runtimeId=$runtimeId pid=${Process.myPid()}")
                    bridge.start()
                    thread(name = "reinkit-control") { server.serve(listener) }
                    Looper.loop()
                } finally {
                    listener.close()
                    java.nio.file.Files
                        .deleteIfExists(File(home, "state").toPath())
                }
            }
        }
    }
}

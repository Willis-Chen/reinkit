package dev.reinkit.companion.network

import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.net.VpnService
import android.os.Bundle
import dev.reinkit.platform.network.TetherGrant

@Suppress("DEPRECATION")
class NetworkConsentActivity : Activity() {
    private val grant get() = TetherGrant.find(intent.getStringExtra("request"))

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        val request = grant ?: return finish()
        if (state?.getBoolean("pending") == true) return
        AlertDialog
            .Builder(this)
            .setTitle("ReinKit · 使用电脑的网络？")
            .setMessage("设备的 IPv4 网络流量将通过已连接的电脑转发，DNS 为 ${request.dns}。这会替换已有 VPN。可从通知或系统设置断开。")
            .setNegativeButton(android.R.string.cancel) { _, _ -> deny() }
            .setOnCancelListener { deny() }
            .setPositiveButton(android.R.string.ok) { _, _ ->
                val ask = VpnService.prepare(this)
                if (ask == null) {
                    connect()
                } else {
                    pending = true
                    startActivityForResult(ask, 1)
                }
            }.show()
    }

    private var pending = false

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putBoolean("pending", pending)
        super.onSaveInstanceState(outState)
    }

    override fun onActivityResult(
        requestCode: Int,
        resultCode: Int,
        data: Intent?,
    ) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == 1 && resultCode == RESULT_OK) connect() else deny()
    }

    private fun connect() {
        val request = grant ?: return finish()
        try {
            startForegroundService(Intent(this, TetherService::class.java).putExtra("request", request.id))
        } catch (e: RuntimeException) {
            request.finish("start_${e.javaClass.simpleName}")
        }
        finish()
    }

    private fun deny() {
        grant?.finish("denied")
        finish()
    }
}

package dev.reinkit.companion.audio

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.content.pm.PackageManager
import android.media.projection.MediaProjectionManager
import android.os.Bundle

/** Separate, visible user action for each capture, even when RECORD_AUDIO was granted previously. */
@Suppress("DEPRECATION")
class AudioConsentActivity : Activity() {
    private val grant get() = AudioGrant.find(intent.getStringExtra("request"))
    private var awaitingPermission = false

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        val request = grant ?: return finish()
        awaitingPermission = state?.getBoolean("awaiting") ?: false
        if (awaitingPermission) return
        val subject =
            when {
                request.capability == MIC -> "麦克风声音"
                request.uid == -1 -> "全部应用允许采集的播放音"
                else -> "UID ${request.uid} 允许采集的应用播放音"
            }
        AlertDialog
            .Builder(this)
            .setTitle("ReinKit · 允许本次音频采集？")
            .setMessage("将向已连接的控制端发送$subject。可通过通知停止，本次授权仅使用一次。")
            .setNegativeButton(android.R.string.cancel) { _, _ -> deny() }
            .setOnCancelListener { deny() }
            .setPositiveButton(android.R.string.ok) { _, _ ->
                awaitingPermission = true
                if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                    proceed()
                } else {
                    requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), 1)
                }
            }.show()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putBoolean("awaiting", awaitingPermission)
        super.onSaveInstanceState(outState)
    }

    override fun onRequestPermissionsResult(
        code: Int,
        permissions: Array<out String>,
        results: IntArray,
    ) {
        super.onRequestPermissionsResult(code, permissions, results)
        if (code == 1 && results.firstOrNull() == PackageManager.PERMISSION_GRANTED) proceed() else deny()
    }

    private fun proceed() {
        val request = grant ?: return finish()
        if (request.capability == MIC) {
            arm(null)
        } else {
            startActivityForResult(checkNotNull(getSystemService(MediaProjectionManager::class.java)).createScreenCaptureIntent(), 2)
        }
    }

    override fun onActivityResult(
        requestCode: Int,
        resultCode: Int,
        data: Intent?,
    ) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == 2 && resultCode == RESULT_OK && data != null) arm(data) else deny()
    }

    private fun arm(projection: Intent?) {
        val request = grant ?: return finish()
        val service = if (request.capability == MIC) CaptureService::class.java else PlaybackService::class.java
        try {
            startForegroundService(Intent(this, service).putExtra("request", request.id).putExtra("projection", projection))
        } catch (exception: RuntimeException) {
            request.end("start_${exception.javaClass.simpleName}")
        }
        finish()
    }

    private fun deny() {
        grant?.end("denied")
        finish()
    }
}

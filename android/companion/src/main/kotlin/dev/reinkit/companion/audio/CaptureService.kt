package dev.reinkit.companion.audio

import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.Looper

class PlaybackService : CaptureService()

open class CaptureService : Service() {
    private var grant: AudioGrant? = null

    internal var projection: MediaProjection? = null
        private set

    private val callback =
        object : MediaProjection.Callback() {
            override fun onStop() {
                grant?.end("projection_revoked")
            }
        }

    override fun onBind(intent: Intent?) = null

    @Suppress("DEPRECATION")
    override fun onStartCommand(
        intent: Intent?,
        flags: Int,
        startId: Int,
    ): Int {
        val request = AudioGrant.find(intent?.getStringExtra("request"))
        if (intent == null || request == null) {
            if (grant == null) stopSelf(startId)
            return START_NOT_STICKY
        }
        if (intent.action == "stop") {
            request.end("user_stopped")
            return START_NOT_STICKY
        }
        grant = request
        val playback = request.capability == PLAYBACK
        try {
            val id = if (playback) 131 else 132
            val stop =
                PendingIntent.getService(
                    this,
                    id,
                    Intent(this, javaClass).setAction("stop").putExtra("request", request.id),
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                )
            val manager = checkNotNull(getSystemService(NotificationManager::class.java))
            manager.createNotificationChannel(NotificationChannel("capture", "ReinKit 音频采集", NotificationManager.IMPORTANCE_LOW))
            val builder =
                Notification
                    .Builder(this, "capture")
                    .setSmallIcon(android.R.drawable.ic_btn_speak_now)
                    .setContentTitle(if (playback) "ReinKit · 播放音采集" else "ReinKit · 麦克风采集")
                    .setContentText("点按停止采集")
                    .setContentIntent(stop)
                    .setOngoing(true)
            if (Build.VERSION.SDK_INT >= 31) builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
            val notification = builder.build()
            if (playback && Build.VERSION.SDK_INT >= 29) {
                startForeground(id, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
                val data = checkNotNull(intent.getParcelableExtra<Intent>("projection"))
                val api = checkNotNull(getSystemService(MediaProjectionManager::class.java))
                projection = checkNotNull(api.getMediaProjection(Activity.RESULT_OK, data))
                projection?.registerCallback(callback, Handler(Looper.getMainLooper()))
            } else if (!playback && Build.VERSION.SDK_INT >= 30) {
                startForeground(id, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
            } else {
                check(!playback)
                startForeground(id, notification)
            }
            request.attach(this)
        } catch (exception: RuntimeException) {
            request.end("service_${exception.javaClass.simpleName}")
            stopSelf(startId)
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        grant?.end("service_destroyed")
        projection?.unregisterCallback(callback)
        projection?.stop()
        projection = null
        super.onDestroy()
    }
}

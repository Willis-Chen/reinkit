package dev.reinkit.platform

import android.app.ActivityManager
import android.app.KeyguardManager
import android.content.Context
import android.content.res.Resources
import android.hardware.Sensor
import android.hardware.SensorManager
import android.hardware.display.DisplayManager
import android.os.BatteryManager
import android.os.Build
import android.os.Environment
import android.os.PowerManager
import android.os.Process
import android.os.StatFs
import android.os.SystemClock
import android.telephony.TelephonyManager
import android.util.DisplayMetrics
import java.util.TimeZone

object DeviceInfo {
    fun hardware(context: Context) =
        obj(
            "manufacturer" to Build.MANUFACTURER,
            "brand" to Build.BRAND,
            "model" to Build.MODEL,
            "product" to Build.PRODUCT,
            "device" to Build.DEVICE,
            "board" to Build.BOARD,
            "hardware" to Build.HARDWARE,
            "build" to Build.DISPLAY,
            "sdk" to Build.VERSION.SDK_INT,
            "release" to Build.VERSION.RELEASE,
            "patch" to Build.VERSION.SECURITY_PATCH,
            "abis" to Build.SUPPORTED_ABIS,
            "abis32" to Build.SUPPORTED_32_BIT_ABIS,
            "abis64" to Build.SUPPORTED_64_BIT_ABIS,
            "cores" to Runtime.getRuntime().availableProcessors(),
            "emulatorHint" to (Build.HARDWARE in setOf("ranchu", "goldfish") || Build.PRODUCT.startsWith("sdk_")),
            "features" to
                context.packageManager.systemAvailableFeatures
                    .mapNotNull { it.name }
                    .sorted(),
        )

    fun clock() =
        obj(
            "epochMs" to System.currentTimeMillis(),
            "uptimeMs" to SystemClock.uptimeMillis(),
            "elapsedMs" to SystemClock.elapsedRealtime(),
            "timeZone" to TimeZone.getDefault().id,
            "locales" to
                Resources
                    .getSystem()
                    .configuration.locales
                    .toLanguageTags(),
        )

    fun power(context: Context): com.google.gson.JsonObject {
        val pm = checkNotNull(context.getSystemService(PowerManager::class.java))
        val keyguard = checkNotNull(context.getSystemService(KeyguardManager::class.java))
        return obj(
            "interactive" to pm.isInteractive,
            "powerSave" to pm.isPowerSaveMode,
            "locked" to keyguard.isKeyguardLocked,
            "secure" to keyguard.isDeviceSecure,
            "idle" to pm.isDeviceIdleMode,
            "thermal" to if (Build.VERSION.SDK_INT >= 29) pm.currentThermalStatus else null,
        )
    }

    @Suppress("DEPRECATION")
    fun resources(context: Context): com.google.gson.JsonObject {
        val manager = checkNotNull(context.getSystemService(ActivityManager::class.java))
        val info = ActivityManager.MemoryInfo().apply { manager.getMemoryInfo(this) }
        val bm = checkNotNull(context.getSystemService(BatteryManager::class.java))

        fun disk(path: String) =
            runCatching { StatFs(path).let { obj("available" to it.availableBytes, "total" to it.totalBytes) } }.getOrNull()
        return obj(
            "memory" to obj("available" to info.availMem, "total" to info.totalMem, "low" to info.lowMemory),
            "battery" to
                obj(
                    "percent" to bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY).takeIf { it in 0..100 },
                    "charging" to bm.isCharging,
                ),
            "data" to disk(Environment.getDataDirectory().absolutePath),
            "external" to disk(Environment.getExternalStorageDirectory().absolutePath),
        )
    }

    @Suppress("DEPRECATION")
    fun displays(context: Context) =
        obj(
            "displays" to
                checkNotNull(context.getSystemService(DisplayManager::class.java))
                    .displays
                    .filter { it.isValid && it.name != "ReinKitMirror" }
                    .map { d ->
                        val real = DisplayMetrics().apply { d.getRealMetrics(this) }
                        val app = DisplayMetrics().apply { d.getMetrics(this) }
                        obj(
                            "id" to if (d.displayId == 0) "main" else "display:${d.displayId}",
                            "name" to d.name,
                            "width" to real.widthPixels,
                            "height" to real.heightPixels,
                            "appWidth" to app.widthPixels,
                            "appHeight" to app.heightPixels,
                            "rotation" to d.rotation,
                            "densityDpi" to real.densityDpi,
                            "refreshHz" to d.refreshRate,
                            "state" to d.state,
                        )
                    },
        )

    fun sensors(context: Context) =
        obj(
            "backendUid" to Process.myUid(),
            "sensors" to
                checkNotNull(context.getSystemService(SensorManager::class.java))
                    .getSensorList(Sensor.TYPE_ALL)
                    .take(512)
                    .map {
                        obj(
                            "type" to it.type,
                            "name" to it.name,
                            "vendor" to it.vendor,
                            "kind" to it.stringType,
                            "resolution" to it.resolution.takeIf { r -> r.isFinite() },
                            "wakeUp" to it.isWakeUpSensor,
                        )
                    },
        )

    fun sim(context: Context) = obj("state" to context.getSystemService(TelephonyManager::class.java)?.simState)
}

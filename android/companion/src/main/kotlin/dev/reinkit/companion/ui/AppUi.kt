package dev.reinkit.companion.ui

import android.accessibilityservice.AccessibilityService
import android.content.Context
import android.os.Binder
import android.os.Build
import android.util.Log
import android.view.accessibility.AccessibilityEvent
import com.google.gson.JsonParser
import dev.reinkit.companion.BootstrapProvider
import dev.reinkit.platform.ui.NodeAccess
import dev.reinkit.platform.ui.result
import dev.reinkit.platform.ui.uiEvent

class ReinKitAccessibility : AccessibilityService() {
    private val nodes =
        NodeAccess("app", { serviceInfo }, { serviceInfo = it }, { rootInActiveWindow }) { display ->
            if (Build.VERSION.SDK_INT >= 30) {
                windowsOnAllDisplays[display].orEmpty()
            } else if (display == 0) {
                windows
            } else {
                emptyList()
            }
        }

    override fun onServiceConnected() {
        AppUi.service = nodes
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent) {
        try {
            if (AppUi.service === nodes) BootstrapProvider.uiEvent(uiEvent(event, "app").toString())
        } catch (e: Exception) {
            Log.w("ReinKitUi", "App event capture failed: ${e.javaClass.simpleName}")
        }
    }

    override fun onInterrupt() = Unit

    override fun onUnbind(intent: android.content.Intent?): Boolean {
        if (AppUi.service === nodes) AppUi.service = null
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        if (AppUi.service === nodes) AppUi.service = null
        super.onDestroy()
    }
}

object AppUi {
    @Volatile internal var service: NodeAccess? = null

    @Volatile internal var ime: ReinKitIme? = null

    fun invoke(
        context: Context,
        operation: String,
        params: String,
    ): String {
        require(context.applicationContext != null && params.length <= 64000)
        val identity = Binder.clearCallingIdentity()
        return try {
            val input = JsonParser.parseString(params).asJsonObject
            val response =
                when {
                    operation == "ui.status" -> {
                        result(true).apply {
                            addProperty("app", service != null)
                            addProperty("nativeCompact", true)
                            addProperty("uiPipe", true)
                            addProperty("ime", ime != null)
                            addProperty("editor", ime?.editing == true)
                        }
                    }

                    operation.startsWith("ime.") -> {
                        ime?.invoke(operation, input) ?: result(false, "IME_UNAVAILABLE")
                    }

                    else -> {
                        service?.invoke(operation, input) ?: result(false, "ACCESSIBILITY_UNAVAILABLE")
                    }
                }
            response.toString()
        } finally {
            Binder.restoreCallingIdentity(identity)
        }
    }
}

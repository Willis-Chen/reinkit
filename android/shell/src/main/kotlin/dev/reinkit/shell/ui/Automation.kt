package dev.reinkit.shell.ui

import android.accessibilityservice.AccessibilityServiceInfo
import android.app.UiAutomation
import android.content.Context
import android.os.Build
import android.os.HandlerThread
import android.os.Looper
import android.util.Log
import android.view.accessibility.AccessibilityEvent
import dev.reinkit.platform.ui.NodeAccess

// app_process has no Instrumentation. Do not call connect() without the coexistence flag,
// even if an OEM does not expose the overload accepting flags.
@android.annotation.SuppressLint("PrivateApi")
internal class Automation(
    private val context: Context,
    private val listener: (AccessibilityEvent) -> Unit,
) {
    private var thread: HandlerThread? = null

    @Volatile private var ui: UiAutomation? = null

    @Synchronized
    fun obtain(): UiAutomation {
        ui?.let { return it }
        val connection = Class.forName("android.app.UiAutomationConnection").getConstructor().newInstance()
        val connectionType = Class.forName("android.app.IUiAutomationConnection")
        val type = UiAutomation::class.java
        val handler = HandlerThread("reinkit-ui")
        handler.start()
        val instance =
            try {
                val ctor = type.constructors.firstOrNull { it.parameterTypes.contentEquals(arrayOf(Looper::class.java, connectionType)) }
                val client =
                    if (ctor != null) {
                        ctor.newInstance(handler.looper, connection) as UiAutomation
                    } else {
                        type.getConstructor(Context::class.java, connectionType).newInstance(context, connection)
                    }
                type
                    .getMethod(
                        "connect",
                        Int::class.javaPrimitiveType,
                    ).invoke(client, UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES)
                client
            } catch (e: Exception) {
                handler.quitSafely()
                throw e
            }
        thread = handler
        ui = instance
        try {
            val config = checkNotNull(instance.serviceInfo)
            config.flags =
                // Ask Android to build the semantic hierarchy before our traversal budget applies.
                (config.flags and AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS.inv()) or
                AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS or
                AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
            config.eventTypes = AccessibilityEvent.TYPES_ALL_MASK
            config.notificationTimeout = 30
            instance.serviceInfo = config
            instance.setOnAccessibilityEventListener(listener)
        } catch (e: Exception) {
            release()
            throw e
        }
        return instance
    }

    @Synchronized
    fun release() {
        try {
            ui?.let { UiAutomation::class.java.getMethod("disconnect").invoke(it) }
        } catch (e: ReflectiveOperationException) {
            Log.w("ReinKitUi", "Disconnect failed: ${e.javaClass.simpleName}")
        } finally {
            ui = null
            thread?.quitSafely()
            thread = null
        }
    }

    val active get() = ui != null

    val nodes =
        NodeAccess("shell", { obtain().serviceInfo }, { obtain().serviceInfo = it }, { obtain().rootInActiveWindow }) { display ->
            if (Build.VERSION.SDK_INT >= 30) {
                obtain().windowsOnAllDisplays[display].orEmpty()
            } else if (display == 0) {
                obtain().windows
            } else {
                emptyList()
            }
        }
}

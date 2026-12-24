package dev.reinkit.platform.ui

import android.app.Notification
import android.view.accessibility.AccessibilityEvent
import com.google.gson.JsonObject

/** Snapshot primitive fields only. Never retain framework event instances or forward raw input. */
fun uiEvent(
    event: AccessibilityEvent,
    backend: String,
): JsonObject {
    val type =
        when (event.eventType) {
            AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED -> "window"
            AccessibilityEvent.TYPE_WINDOWS_CHANGED -> "windows"
            AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED -> "content"
            AccessibilityEvent.TYPE_VIEW_ACCESSIBILITY_FOCUSED, AccessibilityEvent.TYPE_VIEW_FOCUSED -> "focus"
            AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED -> "text"
            AccessibilityEvent.TYPE_VIEW_TEXT_SELECTION_CHANGED -> "selection"
            AccessibilityEvent.TYPE_VIEW_SCROLLED -> "scroll"
            AccessibilityEvent.TYPE_VIEW_CLICKED -> "click"
            AccessibilityEvent.TYPE_NOTIFICATION_STATE_CHANGED -> if (event.parcelableData is Notification) "notification" else "toast"
            else -> "other"
        }
    return JsonObject().apply {
        addProperty("backend", backend)
        addProperty("kind", type)
        addProperty(
            "package",
            event.packageName
                ?.toString()
                ?.take(200)
                .orEmpty(),
        )
        addProperty(
            "className",
            event.className
                ?.toString()
                ?.take(200)
                .orEmpty(),
        )
        addProperty("windowId", event.windowId)
        addProperty("uptimeMs", event.eventTime)
        if (type ==
            "window"
        ) {
            addProperty(
                "popup",
                event.className?.toString()?.contains("Dialog") == true || event.packageName?.endsWith("permissioncontroller") == true,
            )
        }
        if (type == "toast" && !event.isPassword) {
            addProperty(
                "message",
                event.text
                    .firstOrNull()
                    ?.toString()
                    ?.take(256),
            )
        }
    }
}

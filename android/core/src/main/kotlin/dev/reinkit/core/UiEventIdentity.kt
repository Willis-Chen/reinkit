package dev.reinkit.core

import com.google.gson.JsonObject

/** Window events may carry null package and class. A missing kind is not an event. */
data class UiEventIdentity(
    val kind: String,
    val origin: String?,
    val window: String?,
    val uptime: String?,
) {
    companion object {
        fun from(data: JsonObject): UiEventIdentity? {
            fun field(key: String) = data[key]?.takeIf { it.isJsonPrimitive }?.asString
            val kind = field("kind") ?: return null
            return UiEventIdentity(kind, field("package"), field("windowId"), field("uptimeMs"))
        }
    }
}

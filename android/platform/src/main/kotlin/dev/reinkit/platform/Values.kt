package dev.reinkit.platform

import com.google.gson.Gson
import com.google.gson.JsonObject

private val gson = Gson()

fun obj(vararg values: Pair<String, Any?>): JsonObject =
    JsonObject().apply {
        for ((name, value) in values) if (value != null) add(name, gson.toJsonTree(value))
    }

fun JsonObject.text(
    name: String,
    default: String? = null,
): String {
    val v = get(name) ?: return requireNotNull(default)
    require(v.isJsonPrimitive && v.asJsonPrimitive.isString)
    return v.asString
}

fun JsonObject.int(
    name: String,
    range: IntRange,
    default: Int? = null,
): Int {
    val v = get(name) ?: return requireNotNull(default)
    require(v.isJsonPrimitive && v.asJsonPrimitive.isNumber)
    val number = v.asDouble
    require(number.toInt().toDouble() == number && number.toInt() in range)
    return number.toInt()
}

fun JsonObject.bool(
    name: String,
    default: Boolean? = null,
): Boolean {
    val v = get(name) ?: return requireNotNull(default)
    require(v.isJsonPrimitive && v.asJsonPrimitive.isBoolean)
    return v.asBoolean
}

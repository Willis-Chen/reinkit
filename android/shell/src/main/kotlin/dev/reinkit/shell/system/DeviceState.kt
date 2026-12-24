package dev.reinkit.shell.system

import android.os.SystemClock
import com.google.gson.JsonObject
import dev.reinkit.core.Rejection
import dev.reinkit.platform.obj

/** Aggregate the same scoped reads as individual calls. Do not grant scopes through device.read. */
internal object DeviceState {
    private val defaults = listOf("displays", "power", "clock", "resources")
    private val sections = defaults + listOf("sim", "ime", "network")

    fun collect(
        params: JsonObject,
        need: (String) -> Unit,
        read: (String) -> JsonObject,
    ): JsonObject {
        need("device.read")
        require(params.keySet().all { it == "include" })
        val selected =
            params["include"]?.let { value ->
                require(value.isJsonArray && value.asJsonArray.size() in 1..sections.size)
                value.asJsonArray
                    .map {
                        require(it.isJsonPrimitive && it.asJsonPrimitive.isString && it.asString in sections)
                        it.asString
                    }.also { require(it.distinct().size == it.size) }
            } ?: defaults
        if ("ime" in selected) need("ime.manage")
        if ("network" in selected) need("network")

        val data = obj("startedAtMs" to SystemClock.elapsedRealtime())
        val errors = JsonObject()
        for (section in selected) {
            try {
                val result = read(section)
                data.add(section, if (section == "displays") result.getAsJsonArray("displays") else result)
            } catch (e: Rejection) {
                if (e.reason == "PERMISSION_DENIED") throw e
                errors.addProperty(section, e.reason)
            } catch (e: InterruptedException) {
                throw e
            } catch (e: Exception) {
                errors.addProperty(section, "READ_UNAVAILABLE")
            }
        }
        if (errors.size() > 0) data.add("errors", errors)
        data.addProperty("finishedAtMs", SystemClock.elapsedRealtime())
        return data
    }
}

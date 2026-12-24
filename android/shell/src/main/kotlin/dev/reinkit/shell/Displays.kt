package dev.reinkit.shell

import android.content.Context
import android.graphics.Point
import android.hardware.display.DisplayManager
import android.view.Display
import dev.reinkit.core.Rejection
import dev.reinkit.core.Surface

internal class Displays(
    context: Context,
) {
    private val manager = checkNotNull(context.getSystemService(DisplayManager::class.java))
    private var version = 0L

    @Volatile private var known = emptyMap<String, Surface>()

    @Suppress("DEPRECATION")
    @Synchronized
    fun refresh(): List<Surface> {
        val old = known
        known =
            manager.displays.filter { it.isValid && it.name != "ReinKitMirror" }.associate { d ->
                val id = if (d.displayId == Display.DEFAULT_DISPLAY) "main" else "display:${d.displayId}"
                val size = Point().apply { d.getRealSize(this) }
                val last = old[id]
                val current = Surface(id, size.x, size.y, d.rotation, last?.version ?: 0)
                id to if (last == current) current else current.copy(version = ++version)
            }
        return known.values.filter { old[it.id] != it } + old.values.filter { it.id !in known }.map { it.copy(version = ++version) }
    }

    init {
        refresh()
    }

    fun list() = known.values.map { it.json() }

    fun get(id: String) = known[id] ?: throw Rejection("SURFACE_UNAVAILABLE")

    fun matches(surface: Surface) = known[surface.id] == surface
}

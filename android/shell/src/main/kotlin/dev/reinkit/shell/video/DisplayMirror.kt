package dev.reinkit.shell.video

import android.annotation.SuppressLint
import android.graphics.Rect
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.os.Build
import android.os.IBinder
import android.util.Log
import android.view.Display
import android.view.Surface
import java.io.Closeable

@SuppressLint("PrivateApi", "DiscouragedPrivateApi")
internal object DisplayMirror {
    private val intType = Integer.TYPE

    fun attach(
        display: Display,
        source: Rect,
        output: Rect,
        surface: Surface,
    ): Closeable =
        attachMirror(
            Build.VERSION.SDK_INT,
            Build.VERSION.CODENAME,
            modern = {
                check(display.isValid)
                val create =
                    DisplayManager::class.java.getMethod(
                        "createVirtualDisplay",
                        String::class.java,
                        intType,
                        intType,
                        intType,
                        Surface::class.java,
                    )
                val args = arrayOf("ReinKitMirror", output.width(), output.height(), display.displayId, surface)
                val mirror = create.invoke(null, *args) as VirtualDisplay?
                mirror?.let { Closeable { it.release() } }
            },
            legacy = { secure ->
                check(display.isValid)
                legacy(display, source, output, surface, secure)
            },
            onFallback = { Log.w("ReinKitVideo", "Mirror fallback on display ${display.displayId}: ${it.javaClass.simpleName}") },
        )

    // Prior to DisplayManager's mirror API SurfaceFlinger projects a source layer stack.
    // Never guess a layer stack from an ordinal or fall back to a different display.
    private fun legacy(
        display: Display,
        source: Rect,
        output: Rect,
        surface: Surface,
        secure: Boolean,
    ): Closeable {
        val layerStack =
            try {
                Display::class.java.getMethod("getLayerStack").invoke(display) as Int
            } catch (_: NoSuchMethodException) {
                Display::class.java
                    .getDeclaredField("mLayerStack")
                    .apply { isAccessible = true }
                    .getInt(display)
            }
        check(layerStack >= 0)
        val sc = Class.forName("android.view.SurfaceControl")
        val binder = IBinder::class.java
        val destroy = sc.getMethod("destroyDisplay", binder)
        val token =
            checkNotNull(
                sc
                    .getMethod("createDisplay", String::class.java, java.lang.Boolean.TYPE)
                    .invoke(null, "ReinKitMirror", secure),
            )
        val mirror = Closeable { destroy.invoke(null, token) }
        try {
            sc.getMethod("openTransaction").invoke(null)
            try {
                sc.getMethod("setDisplaySurface", binder, Surface::class.java).invoke(null, token, surface)
                sc
                    .getMethod("setDisplayProjection", binder, intType, Rect::class.java, Rect::class.java)
                    .invoke(null, token, 0, source, output)
                sc.getMethod("setDisplayLayerStack", binder, intType).invoke(null, token, layerStack)
            } finally {
                sc.getMethod("closeTransaction").invoke(null)
            }
            return mirror
        } catch (e: Exception) {
            mirror.close()
            throw e
        }
    }
}

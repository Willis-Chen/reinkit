package dev.reinkit.shell.video

import java.io.Closeable
import java.lang.reflect.InvocationTargetException

/** Choose once when attaching the encoder. A black frame is never a reason to change backends. */
internal fun attachMirror(
    sdk: Int,
    codename: String,
    modern: () -> Closeable?,
    legacy: (Boolean) -> Closeable?,
    onFallback: (Exception) -> Unit,
): Closeable {
    // Android S previews still reported API 30. From S onward Shell must use ordinary mirrors.
    val oldRelease = sdk < 30 || (sdk == 30 && codename != "S")
    val first =
        try {
            return checkNotNull(if (oldRelease) legacy(true) else modern()) { "Mirror creation returned null" }
        } catch (e: Exception) {
            val cause = if (e is InvocationTargetException) e.targetException else e
            if (cause is Error || cause is SecurityException || cause is InterruptedException) throw cause
            if (e !is ReflectiveOperationException && e !is RuntimeException) throw e
            e
        }
    onFallback(first)
    try {
        return checkNotNull(if (oldRelease) modern() else legacy(false)) { "Fallback mirror creation returned null" }
    } catch (e: Exception) {
        if (first !== e) e.addSuppressed(first)
        throw e
    }
}

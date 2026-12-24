package dev.reinkit.shell.input

import android.content.ClipData
import android.os.IBinder
import dev.reinkit.core.Rejection
import java.lang.reflect.InvocationTargetException
import java.lang.reflect.Method

// Resolve the first supported clipboard signature before dispatching a write exactly once.
internal fun clipboardMethod(
    type: Class<*>,
    name: String,
): Method {
    val string = String::class.java
    val int = Integer.TYPE
    val bool = java.lang.Boolean.TYPE
    val write = name == "setPrimaryClip"
    val prefix = if (write) listOf(ClipData::class.java) else emptyList()
    val signatures =
        buildList {
            add(listOf(string, int))
            add(listOf(string, string, int))
            add(listOf(string, string, int, int))
            if (!write) add(listOf(string, int, string))
            add(listOf(string, string, int, int, bool))
            if (!write) add(listOf(string, string, string, string, int, int, bool))
            add(listOf(string))
        }
    val methods = type.methods.filter { it.name == name }
    return signatures.firstNotNullOfOrNull { signature ->
        methods.singleOrNull { it.parameterTypes.toList() == prefix + signature }
    } ?: throw Rejection("CLIPBOARD_UNAVAILABLE")
}

// A standalone app_process has no LoadedApk for clipboard attribution. Use the
// actual shell UID's package and the current user/display, never a target app.
@android.annotation.SuppressLint("PrivateApi")
internal class ShellClipboard {
    private val type = Class.forName("android.content.IClipboard")
    private val reader by lazy { clipboardMethod(type, "getPrimaryClip") }
    private val writer by lazy { clipboardMethod(type, "setPrimaryClip") }
    private val remote =
        Class
            .forName("android.content.IClipboard\$Stub")
            .getMethod("asInterface", IBinder::class.java)
            .invoke(null, Class.forName("android.os.ServiceManager").getMethod("getService", String::class.java).invoke(null, "clipboard"))

    private fun call(
        method: Method,
        clip: ClipData? = null,
    ): Any? {
        var packageSet = false
        val parameters =
            method.parameterTypes.map { parameter ->
                when (parameter) {
                    ClipData::class.java -> requireNotNull(clip)
                    String::class.java -> if (packageSet) null else "com.android.shell".also { packageSet = true }
                    Int::class.javaPrimitiveType -> 0
                    Boolean::class.javaPrimitiveType -> true
                    else -> throw Rejection("CLIPBOARD_UNAVAILABLE")
                }
            }
        try {
            return method.invoke(remote, *parameters.toTypedArray())
        } catch (e: InvocationTargetException) {
            if (e.cause is SecurityException) throw Rejection("CLIPBOARD_DENIED")
            throw e
        }
    }

    fun read() =
        (call(reader) as? ClipData)
            ?.takeIf { it.itemCount > 0 }
            ?.getItemAt(0)
            ?.text
            ?.toString()

    fun write(text: String) {
        require(text.length <= 65536)
        call(writer, ClipData.newPlainText("ReinKit", text))
    }
}

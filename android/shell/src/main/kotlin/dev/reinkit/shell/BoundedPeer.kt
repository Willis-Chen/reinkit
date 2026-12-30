package dev.reinkit.shell

import android.os.ParcelFileDescriptor
import com.google.gson.JsonParser
import dev.reinkit.core.Rejection
import dev.reinkit.ipc.IAppCapabilities
import java.util.concurrent.Callable
import java.util.concurrent.ExecutionException
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.SynchronousQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/** Do not let stalled synchronous Binder calls occupy the input lane indefinitely.
 * Cancelling a Future cannot undo a transaction already sent to the other UID.
 */
internal class BoundedPeer(
    private val provider: IAppCapabilities,
) : IAppCapabilities by provider {
    // Probe once per registered peer. Older companions only support the String transaction.
    private val uiPipe by lazy {
        JsonParser.parseString(provider.ui("ui.status", "{}")).asJsonObject["uiPipe"]?.asBoolean == true
    }

    override fun ui(
        operation: String,
        params: String,
    ): String =
        call(1800) {
            if ((operation == "ui.tree" || operation == "ui.windows") && uiPipe) {
                val input = provider.readUi(operation, params)
                ParcelFileDescriptor.AutoCloseInputStream(input).bufferedReader().use { it.readText() }
            } else {
                provider.ui(operation, params)
            }
        }

    override fun platform(
        operation: String,
        params: String,
    ): String =
        call(if (operation.startsWith("network.")) 9000 else 2000) {
            provider.platform(operation, params)
        }

    private fun call(
        timeout: Long,
        run: () -> String,
    ): String {
        val job =
            try {
                calls.submit(Callable { run() })
            } catch (e: RejectedExecutionException) {
                throw Rejection("COMPANION_BUSY")
            }
        try {
            return job.get(timeout, TimeUnit.MILLISECONDS)
        } catch (e: TimeoutException) {
            job.cancel(true)
            throw e
        } catch (e: ExecutionException) {
            throw (e.cause as? Exception ?: e)
        }
    }

    companion object {
        private val calls = ThreadPoolExecutor(0, 6, 15, TimeUnit.SECONDS, SynchronousQueue())
    }
}

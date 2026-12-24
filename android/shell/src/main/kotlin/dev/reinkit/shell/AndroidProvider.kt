package dev.reinkit.shell

import android.app.ActivityManager
import android.content.AttributionSource
import android.content.Context
import android.content.pm.ApplicationInfo
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.os.Binder
import android.os.Build
import android.os.Bundle
import android.util.Log
import dev.reinkit.ipc.Bootstrap
import dev.reinkit.ipc.IRuntimeBridge
import java.io.Closeable

// Only the app_process bootstrap needs framework APIs outside the application SDK.
// There is no public SDK entry point for acquiring a provider from a standalone shell
// process. Keep reflection inside this adapter and fail closed on unsupported ROMs.
@android.annotation.SuppressLint("PrivateApi")
internal class AndroidProvider private constructor(
    val context: Context,
) {
    private val pm = context.packageManager
    private val amType = Class.forName("android.app.IActivityManager")
    private val am = ActivityManager::class.java.getMethod("getService").invoke(null)
    private val authority = Bootstrap.AUTHORITY

    @Suppress("DEPRECATION")
    fun verify(allowStopped: Boolean): Int {
        val flags = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES
        val info =
            try {
                pm.getPackageInfo(Bootstrap.PACKAGE, flags)
            } catch (_: PackageManager.NameNotFoundException) {
                throw Missing()
            }
        val provider = checkNotNull(pm.resolveContentProvider(authority, 0)) { "Provider missing" }
        check(provider.packageName == Bootstrap.PACKAGE)
        val app = checkNotNull(info.applicationInfo)
        check(app.uid == provider.applicationInfo.uid && app.uid in 10000..99999)
        val apk = checkNotNull(System.getenv("CLASSPATH"))
        val own = pm.getPackageArchiveInfo(apk, flags)
        verifyCompanionIdentity(
            info.currentSigners(),
            own != null,
            own?.currentSigners(),
            if (Build.VERSION.SDK_INT >= 28) info.longVersionCode else info.versionCode.toLong(),
            info.versionName,
        ) { verifiedShellSigners(apk) }
        if (!allowStopped && app.flags and ApplicationInfo.FLAG_STOPPED != 0) throw Stopped()
        return app.uid
    }

    @Suppress("DEPRECATION")
    private fun PackageInfo.currentSigners(): Array<Signature>? =
        if (Build.VERSION.SDK_INT >= 28) signingInfo?.apkContentsSigners else signatures

    // Some ROMs cannot parse even an installed APK from app_process. Use the
    // platform's full APK verifier, never an unchecked certificate reader.
    private fun verifiedShellSigners(apk: String): Array<Signature>? {
        if (Build.VERSION.SDK_INT < 30) return null
        val parsing = "android.content.pm.parsing.result."
        val parser = Class.forName(parsing + "ParseTypeImpl").getMethod("forDefaultParsing").invoke(null)
        val resultType = Class.forName(parsing + "ParseResult")
        val verify =
            Class.forName("android.util.apk.ApkSignatureVerifier").getMethod(
                "verify",
                Class.forName(parsing + "ParseInput"),
                String::class.java,
                Int::class.javaPrimitiveType,
            )
        val result = verify.invoke(null, parser, apk, 2)
        if (resultType.getMethod("isError").invoke(result) != false) return null
        val details = resultType.getMethod("getResult").invoke(result) ?: return null
        val signers = details.javaClass.getMethod("getSignatures").invoke(details) as? Array<*> ?: return null
        val signer = signers.singleOrNull() as? Signature ?: return null
        return arrayOf(signer)
    }

    class SignerUnavailable : Exception()

    class SignerMismatch : Exception()

    class Missing : Exception()

    class Stopped : Exception()

    class VersionMismatch : Exception()

    fun attach(
        bridge: IRuntimeBridge,
        challenge: String,
    ): Closeable {
        val token = Binder()
        val acquire = amType.methods.single { it.name == "getContentProviderExternal" }
        val holder =
            checkNotNull(
                if (acquire.parameterCount == 4) {
                    acquire.invoke(am, authority, 0, token, "reinkit")
                } else {
                    acquire.invoke(am, authority, 0, token)
                },
            )
        val handle =
            Closeable {
                amType.methods.single { it.name == "removeContentProviderExternal" }.invoke(am, authority, token)
            }
        try {
            val provider = holder.javaClass.getField("provider").get(holder)
            val extras =
                Bundle().apply {
                    putBinder(Bootstrap.HANDLE, bridge.asBinder())
                    putString(Bootstrap.CHALLENGE, challenge)
                }
            val call =
                Class.forName("android.content.IContentProvider").methods.single {
                    it.name == "call" &&
                        java.lang.reflect.Modifier
                            .isAbstract(it.modifiers)
                }
            val pkg = "com.android.shell"
            val args =
                when {
                    Build.VERSION.SDK_INT >= 31 -> {
                        arrayOf(
                            AttributionSource.Builder(Bootstrap.SHELL_UID).setPackageName(pkg).build(),
                            authority,
                            Bootstrap.ATTACH,
                            null,
                            extras,
                        )
                    }

                    call.parameterCount == 6 -> {
                        arrayOf(pkg, null, authority, Bootstrap.ATTACH, null, extras)
                    }

                    call.parameterCount == 5 -> {
                        arrayOf(pkg, authority, Bootstrap.ATTACH, null, extras)
                    }

                    else -> {
                        arrayOf(pkg, Bootstrap.ATTACH, null, extras)
                    }
                }
            checkNotNull(call.invoke(provider, *args))
            return handle
        } catch (e: Exception) {
            handle.close()
            throw e
        }
    }

    companion object {
        fun create(): AndroidProvider? =
            try {
                initialize()
            } catch (e: Exception) {
                Log.e("ReinKitBridge", "Shell bootstrap unavailable", e)
                null
            }

        private fun initialize(): AndroidProvider {
            val type = Class.forName("android.app.ActivityThread")
            val thread = type.getMethod("systemMain").invoke(null)
            val context = type.getMethod("getSystemContext").invoke(thread) as Context
            // Older DisplayManager implementations dereference the application context
            // for secondary displays. A package context in app_process has no Application.
            if (Build.VERSION.SDK_INT < 31) return AndroidProvider(context)
            // Android 12+ services use AttributionSource. Keep the real Shell UID/package.
            val shell =
                try {
                    context.createPackageContext("com.android.shell", 0).also {
                        check(it.applicationInfo.uid == Bootstrap.SHELL_UID)
                    }
                } catch (e: PackageManager.NameNotFoundException) {
                    Log.w("ReinKitBridge", "Shell package unavailable, using system context")
                    context
                }
            return AndroidProvider(shell)
        }
    }
}

// Match the current signer only. A resolved archive with no unique signer
// must not switch verification paths. Version comes from this Shell build.
internal fun <T : Any> verifyCompanionIdentity(
    installed: Array<T>?,
    parsed: Boolean,
    archive: Array<T>?,
    version: Long,
    name: String?,
    verifyShell: () -> Array<T>?,
) {
    val app = installed?.singleOrNull() ?: throw AndroidProvider.SignerUnavailable()
    val shell =
        if (parsed) {
            archive
        } else {
            try {
                verifyShell()
            } catch (_: Exception) {
                throw AndroidProvider.SignerUnavailable()
            }
        }
    val expected = shell?.singleOrNull() ?: throw AndroidProvider.SignerUnavailable()
    if (app != expected) throw AndroidProvider.SignerMismatch()
    if (version != BuildConfig.VERSION_CODE.toLong() || name != BuildConfig.VERSION_NAME) throw AndroidProvider.VersionMismatch()
}

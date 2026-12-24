package dev.reinkit.shell.application

import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import com.google.gson.JsonObject
import dev.reinkit.core.AppSignals
import dev.reinkit.core.FilePolicy
import dev.reinkit.core.Rejection
import dev.reinkit.platform.bool
import dev.reinkit.platform.int
import dev.reinkit.platform.obj
import dev.reinkit.platform.text
import dev.reinkit.shell.system.Commands
import java.io.File

/** Android user 0. No generic Intent, command or arbitrary path entry point. */
@Suppress("DEPRECATION")
internal class ApplicationOps(
    context: Context,
    event: (JsonObject) -> Unit,
) {
    private val manager = context.packageManager
    private val monitor = AppMonitor(event)

    fun stopMonitoring() = monitor.stop()

    fun invoke(
        name: String,
        p: JsonObject,
        write: () -> Unit,
    ): JsonObject {
        when (name) {
            "app.current" -> return current()
            "app.list" -> return list(p)
            "app.install" -> return install(p, write)
            "app.open" -> return open(p, write)
            "app.monitor" -> return monitor.configure(p, write)
            "app.failures" -> return recentFailures(p)
        }
        val pkg = AppSignals.pkg(p.text("package"))
        return when (name) {
            "app.info" -> {
                info(pkg)
            }

            "app.launch", "app.restart" -> {
                val target = launcher(pkg) ?: throw Rejection("NO_LAUNCHER")
                if (name == "app.restart") stop(pkg, write)
                start(listOf("-n", target, "-a", Intent.ACTION_MAIN, "-c", Intent.CATEGORY_LAUNCHER), write)
            }

            "app.start" -> {
                val target = AppSignals.component(pkg, p.text("activity"))
                val args = mutableListOf("-n", target)
                p.getAsJsonObject("extras")?.let { extra ->
                    require(extra.size() <= 16)
                    for ((k, v) in extra.entrySet()) {
                        require(k.matches(Regex("[a-zA-Z0-9_.]{1,120}")))
                        require(v.isJsonPrimitive && v.asJsonPrimitive.isString && v.asString.length <= 8192)
                        args.addAll(listOf("--es", k, v.asString))
                    }
                }
                start(args, write)
            }

            "app.stop" -> {
                stop(pkg, write)
            }

            "app.uninstall", "app.clear" -> {
                mutablePackage(pkg)
                val verb = if (name == "app.uninstall") "uninstall" else "clear"
                write()
                success(Commands.run("pm", verb, "--user", "0", pkg, timeoutMs = 30000))
            }

            "app.permissions" -> {
                permissions(pkg)
            }

            "app.grant", "app.revoke" -> {
                val permission = AppSignals.pkg(p.text("permission"))
                if (permission !in packageInfo(pkg).requestedPermissions.orEmpty()) throw Rejection("PERMISSION_NOT_REQUESTED")
                if (manager.getPermissionInfo(permission, 0).protectionLevel and android.content.pm.PermissionInfo.PROTECTION_MASK_BASE !=
                    android.content.pm.PermissionInfo.PROTECTION_DANGEROUS
                ) {
                    throw Rejection("NOT_RUNTIME_PERMISSION")
                }
                val grant = name == "app.grant"
                write()
                Commands.run("pm", if (grant) "grant" else "revoke", "--user", "0", pkg, permission)
                if (granted(pkg, permission) != grant) throw Rejection("PERMISSION_UNCHANGED")
                obj("ok" to true, "granted" to grant)
            }

            "app.processes" -> {
                processes(pkg)
            }

            "app.wait" -> {
                waitFor(pkg, p)
            }

            "app.share" -> {
                share(pkg, p, write)
            }

            else -> {
                throw Rejection("OPERATION_UNKNOWN")
            }
        }
    }

    private fun mutablePackage(pkg: String) {
        if (pkg == "dev.reinkit.companion" || pkg == "com.android.shell") throw Rejection("PROTECTED_PACKAGE")
        val app = checkNotNull(packageInfo(pkg).applicationInfo)
        if (app.flags and ApplicationInfo.FLAG_SYSTEM != 0) throw Rejection("SYSTEM_PACKAGE")
    }

    private fun stop(
        pkg: String,
        write: () -> Unit,
    ): JsonObject {
        if (pkg == "dev.reinkit.companion" || pkg == "com.android.shell" || pkg == "android") throw Rejection("PROTECTED_PACKAGE")
        packageInfo(pkg)
        write()
        Commands.run("am", "force-stop", "--user", "0", pkg)
        return obj("ok" to true)
    }

    private fun packageInfo(pkg: String): PackageInfo =
        try {
            manager.getPackageInfo(pkg, PackageManager.GET_PERMISSIONS)
        } catch (_: PackageManager.NameNotFoundException) {
            throw Rejection("APP_NOT_INSTALLED")
        }

    private fun launcher(pkg: String) = manager.getLaunchIntentForPackage(pkg)?.component?.flattenToShortString()

    private fun granted(
        pkg: String,
        permission: String,
    ) = manager.checkPermission(permission, pkg) == PackageManager.PERMISSION_GRANTED

    private fun permissions(pkg: String) =
        obj(
            "permissions" to
                packageInfo(pkg).requestedPermissions.orEmpty().map {
                    obj("name" to it, "granted" to granted(pkg, it))
                },
        )

    private fun summary(info: PackageInfo): JsonObject {
        val app = checkNotNull(info.applicationInfo)
        val version = if (Build.VERSION.SDK_INT >= 28) info.longVersionCode else info.versionCode.toLong()
        return obj(
            "package" to info.packageName,
            "versionName" to info.versionName,
            "versionCode" to version,
            "uid" to app.uid,
            "system" to (app.flags and ApplicationInfo.FLAG_SYSTEM != 0),
            "enabled" to app.enabled,
        )
    }

    private fun list(p: JsonObject): JsonObject {
        val filter = p.text("filter", "all")
        require(filter in setOf("all", "system", "thirdParty"))
        val args = mutableListOf("pm", "list", "packages", "--user", "0")
        if (filter != "all") args.add(if (filter == "system") "-s" else "-3")
        val apps =
            Commands
                .run(*args.toTypedArray())
                .lineSequence()
                .filter { it.startsWith("package:") }
                .map { it.removePrefix("package:").trim() }
                .sorted()
                .toList()
        val offset = p.int("offset", 0..100000, 0)
        val limit = p.int("limit", 1..500, 200)
        return obj("total" to apps.size, "apps" to apps.drop(offset).take(limit).map { summary(packageInfo(it)) })
    }

    private fun info(pkg: String): JsonObject {
        val data = packageInfo(pkg)
        val app = checkNotNull(data.applicationInfo)
        return summary(data).apply {
            launcher(pkg)?.let { addProperty("launcher", it) }
            addProperty("label", manager.getApplicationLabel(app).toString().take(256))
            addProperty("targetSdk", app.targetSdkVersion)
            addProperty("minSdk", app.minSdkVersion)
            addProperty("processName", app.processName)
            addProperty("apkPath", app.sourceDir)
            add("splitApkPaths", obj("paths" to app.splitSourceDirs.orEmpty())["paths"])
            addProperty("debuggable", app.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0)
            addProperty("installedAt", data.firstInstallTime)
            addProperty("updatedAt", data.lastUpdateTime)
        }
    }

    private fun current(): JsonObject {
        val app = AppSignals.foreground(Commands.run("dumpsys", "activity", "activities"))
        val window = AppSignals.focusedWindow(Commands.run("dumpsys", "window", if (Build.VERSION.SDK_INT < 29) "windows" else "displays"))
        val active = app ?: window ?: throw Rejection("NO_FOREGROUND")
        return obj(
            "package" to active.packageName,
            "activity" to active.activity,
            "windowPackage" to window?.packageName,
            "windowActivity" to window?.activity,
        )
    }

    private fun processes(pkg: String): JsonObject {
        val uid = checkNotNull(packageInfo(pkg).applicationInfo).uid
        val rows =
            Commands
                .run("ps", "-A", "-o", "PID,UID,STAT,NAME")
                .lineSequence()
                .mapNotNull {
                    val columns = it.trim().split(Regex("\\s+"), limit = 4)
                    if (columns.size != 4 || columns[1].toIntOrNull() != uid || !(columns[3] == pkg || columns[3].startsWith("$pkg:"))) {
                        null
                    } else {
                        obj("pid" to columns[0].toInt(), "uid" to uid, "state" to columns[2], "name" to columns[3])
                    }
                }.toList()
        val services =
            Commands
                .run("dumpsys", "activity", "services", pkg)
                .lineSequence()
                .filter { it.contains("ServiceRecord{") }
                .mapNotNull {
                    Regex("""\bu0 ([\w.]+/[\w.$]+) """)
                        .find(it)
                        ?.groupValues
                        ?.get(1)
                        ?.takeIf { v -> v.startsWith("$pkg/") }
                }.distinct()
                .take(128)
                .toList()
        return obj("processes" to rows, "services" to services)
    }

    private fun waitFor(
        pkg: String,
        p: JsonObject,
    ): JsonObject {
        val until = SystemClock.elapsedRealtime() + p.int("timeoutMs", 0..30000, 5000)
        val expected = p.text("state", "foreground")
        require(expected in setOf("foreground", "background", "running", "stopped"))
        val activity = p.text("activity", "")
        do {
            val matched =
                if (expected == "foreground" || expected == "background") {
                    val active = current()
                    val same =
                        active.text("package") == pkg &&
                            (activity.isEmpty() || active.text("activity").removePrefix(pkg) == activity.removePrefix(pkg))
                    same == (expected == "foreground")
                } else {
                    val running = processes(pkg).getAsJsonArray("processes").size() > 0
                    running == (expected == "running")
                }
            if (matched) return obj("ok" to true, "state" to expected)
            val left = until - SystemClock.elapsedRealtime()
            if (left <= 0) break
            Thread.sleep(minOf(left, 250))
        } while (true)
        throw Rejection("WAIT_TIMEOUT")
    }

    private fun open(
        p: JsonObject,
        write: () -> Unit,
    ): JsonObject {
        val data = p.text("url")
        val scheme = Uri.parse(data).scheme?.lowercase()
        require(data.length <= 8192 && scheme != null && scheme.matches(Regex("[a-z][a-z0-9+.-]*")))
        require(scheme !in setOf("file", "content", "intent", "javascript", "data"))
        val args = mutableListOf("-a", Intent.ACTION_VIEW, "-c", Intent.CATEGORY_BROWSABLE, "-d", data)
        if (p.has("package")) args.addAll(listOf("-p", AppSignals.pkg(p.text("package"))))
        return start(args, write)
    }

    private fun share(
        pkg: String,
        p: JsonObject,
        write: () -> Unit,
    ): JsonObject {
        val args = mutableListOf("-a", Intent.ACTION_SEND, "-p", pkg)
        require(p.has("text") xor p.has("uri"))
        if (p.has("text")) {
            val text = p.text("text")
            require(text.length <= 32000)
            args.addAll(listOf("-t", "text/plain", "--es", Intent.EXTRA_TEXT, text))
        } else {
            val uri = p.text("uri")
            require(
                uri.matches(
                    Regex("""content://media/(external|external_primary)/(images/media|audio/media|video/media|file|downloads)/\d+"""),
                ),
            )
            val mime = p.text("mimeType")
            require(mime.matches(Regex("""[\w.+*-]+/[\w.+*-]+""")))
            args.addAll(listOf("-t", mime, "--grant-read-uri-permission", "--eu", Intent.EXTRA_STREAM, uri))
        }
        return start(args, write)
    }

    private fun start(
        args: List<String>,
        write: () -> Unit,
    ): JsonObject {
        write()
        val output = Commands.run("am", "start", "-W", "--user", "0", *args.toTypedArray(), timeoutMs = 15000)
        if (output.contains("Error:") || !Regex("(?m)^Status:\\s*ok").containsMatchIn(output)) throw Rejection("APP_START_FAILED")
        return obj("ok" to true)
    }

    private fun success(output: String): JsonObject {
        if (!output.lineSequence().any { it.trim() == "Success" }) throw Rejection("PACKAGE_CHANGE_FAILED")
        return obj("ok" to true)
    }

    private fun install(
        p: JsonObject,
        write: () -> Unit,
    ): JsonObject {
        val dir = File("/data/local/tmp/reinkit/files")
        val file = File(dir, FilePolicy.path(p.text("path")))
        require(file.canonicalFile == file && file.isFile && file.extension == "apk" && file.path.startsWith("${dir.path}/"))
        write()
        // A concurrent files.push replacing the workspace path must not switch APKs after validation.
        val staged = File.createTempFile("install-", ".apk", dir.parentFile)
        try {
            file.inputStream().use { input -> staged.outputStream().use { output -> input.copyTo(output) } }
            return installStaged(staged, p, write)
        } finally {
            java.nio.file.Files
                .deleteIfExists(staged.toPath())
        }
    }

    private fun installStaged(
        file: File,
        p: JsonObject,
        write: () -> Unit,
    ): JsonObject {
        val apk = manager.getPackageArchiveInfo(file.path, 0) ?: throw Rejection("INVALID_APK")
        val pkg = apk.packageName
        require(pkg == AppSignals.pkg(p.text("package")))
        if (pkg == "dev.reinkit.companion" || pkg == "com.android.shell") throw Rejection("PROTECTED_PACKAGE")
        val args = mutableListOf("pm", "install", "--user", "0")
        if (p.bool("replace", false)) {
            args.add("-r")
        } else {
            try {
                manager.getPackageInfo(pkg, 0)
                throw Rejection("ALREADY_INSTALLED")
            } catch (_: PackageManager.NameNotFoundException) {
                // New install. Never request a replacement without the caller opting in.
            }
        }
        if (p.bool("testOnly", false)) args.add("-t")
        args.add(file.path)
        write()
        success(Commands.run(*args.toTypedArray(), timeoutMs = 60000))
        return info(pkg)
    }
}

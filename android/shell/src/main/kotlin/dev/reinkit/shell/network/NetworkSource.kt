package dev.reinkit.shell.network

import android.content.Context
import android.net.ProxyInfo
import android.net.wifi.WifiConfiguration
import android.net.wifi.WifiManager
import android.os.Build
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import dev.reinkit.core.Rejection
import dev.reinkit.ipc.Bootstrap
import dev.reinkit.ipc.IAppCapabilities
import dev.reinkit.platform.bool
import dev.reinkit.platform.int
import dev.reinkit.platform.obj
import dev.reinkit.platform.text
import dev.reinkit.shell.system.Commands
import java.util.UUID

@Suppress("DEPRECATION")
internal class NetworkSource(
    private val context: Context,
    private val peer: () -> IAppCapabilities?,
) {
    private val wifi get() = checkNotNull(context.getSystemService(WifiManager::class.java))

    fun invoke(
        name: String,
        p: JsonObject,
        write: () -> Unit,
    ): JsonObject {
        fun app(operation: String): JsonObject {
            val remote = peer() ?: throw Rejection("COMPANION_UNAVAILABLE")
            return JsonParser.parseString(remote.platform(operation, p.toString())).asJsonObject
        }
        when (name) {
            "network.status" -> return app(name).apply {
                addProperty("airplane", settings("get", "airplane_mode_on") == "1")
                addProperty("proxy", settings("get", "http_proxy").takeUnless { it == "null" || it == ":0" } ?: "")
                val ssid =
                    if (Build.VERSION.SDK_INT >= 30) {
                        Regex("Wifi is connected to \"(.*)\"").find(Commands.run("cmd", "wifi", "status"))?.groupValues?.get(1)
                    } else {
                        wifi.connectionInfo?.ssid?.trim('"')
                    }
                if (ssid != null) addProperty("ssid", ssid)
            }

            "network.check", "network.tether.status" -> return app(name)

            "network.wifi.list" -> return list()

            else -> write()
        }
        when (name) {
            "network.tether.start" -> {
                val ticket = app("network.tether.prepare").text("request")
                require(UUID.fromString(ticket).toString() == ticket)
                try {
                    start(
                        "am",
                        "start",
                        "--user",
                        "0",
                        "-n",
                        "${Bootstrap.PACKAGE}/.network.NetworkConsentActivity",
                        "--es",
                        "request",
                        ticket,
                    )
                } catch (e: Exception) {
                    app("network.tether.stop")
                    throw e
                }
                return app("network.tether.status")
            }

            "network.tether.stop", "network.tether.renew" -> {
                return app(name)
            }

            "network.vpn.disconnect" -> {
                if (app("network.tether.status").text("state") != "stopped") return app("network.tether.stop")
                return panel("android.settings.VPN_SETTINGS")
            }

            "network.wifi.enable" -> {
                Commands.run("svc", "wifi", if (p.bool("enabled")) "enable" else "disable")
            }

            "network.wifi.add", "network.wifi.connect" -> {
                return connect(p, name.endsWith("connect"))
            }

            "network.wifi.disconnect" -> {
                if (Build.VERSION.SDK_INT >= 29 || !wifi.disconnect()) return panel("android.settings.WIFI_SETTINGS")
            }

            "network.wifi.remove" -> {
                val id = p.int("networkId", 0..Int.MAX_VALUE)
                if (Build.VERSION.SDK_INT >= 30) {
                    wifiCommand("forget-network", id.toString())
                } else if (!wifi.removeNetwork(id)) {
                    throw Rejection("WIFI_REJECTED")
                }
            }

            "network.wifi.proxy" -> {
                return proxy(p)
            }

            "network.proxy.set" -> {
                settings("put", "http_proxy", "${host(p)}:${p.int("port", 1..65535)}")
            }

            "network.proxy.clear" -> {
                settings("put", "http_proxy", ":0")
            }

            "network.airplane.set" -> {
                val enabled = p.bool("enabled")
                if (Build.VERSION.SDK_INT >= 30) {
                    Commands.run("cmd", "connectivity", "airplane-mode", if (enabled) "enable" else "disable")
                } else {
                    return panel("android.settings.AIRPLANE_MODE_SETTINGS")
                }
            }

            else -> {
                throw Rejection("OPERATION_UNKNOWN")
            }
        }
        return obj("accepted" to true)
    }

    private fun settings(vararg args: String) = Commands.run("settings", args[0], "global", *args.drop(1).toTypedArray())

    private fun host(p: JsonObject) =
        p.text("host").also {
            require(it.matches(Regex("[A-Za-z0-9][A-Za-z0-9.-]{0,252}")))
        }

    private fun proxy(p: JsonObject): JsonObject {
        val id = p.int("networkId", 0..Int.MAX_VALUE)
        val value = if (p.bool("clear", false)) null else ProxyInfo.buildDirectProxy(host(p), p.int("port", 1..65535))
        if (Build.VERSION.SDK_INT < 29) {
            try {
                val saved = savedNetworks().firstOrNull { it.networkId == id }
                if (saved != null) {
                    saved.httpProxy = value
                    if (wifi.updateNetwork(saved) != -1) return obj("accepted" to true)
                }
            } catch (e: SecurityException) {
                android.util.Log.i("ReinKitNetwork", "Wi-Fi proxy requires user interaction")
            }
        }
        return panel("android.settings.WIFI_SETTINGS")
    }

    private fun start(vararg args: String) {
        val output = Commands.run(*args)
        if (!output.contains("Starting: Intent") || output.contains("Error:")) throw Rejection("ACTIVITY_UNAVAILABLE")
    }

    private fun panel(action: String): JsonObject {
        start("am", "start", "--user", "0", "-a", action)
        return obj("accepted" to false, "state" to "needsConsent", "reason" to "system_settings")
    }

    private fun wifiCommand(vararg args: String): String {
        val result = Commands.run("cmd", "wifi", *args)
        if (Regex("(?im)^(failed|exception|unknown command|error)").containsMatchIn(result)) throw Rejection("WIFI_REJECTED")
        return result
    }

    private fun savedNetworks(): List<WifiConfiguration> {
        if (context.checkSelfPermission(android.Manifest.permission.ACCESS_FINE_LOCATION) !=
            android.content.pm.PackageManager.PERMISSION_GRANTED
        ) {
            throw SecurityException("Wi-Fi location access denied")
        }
        return wifi.configuredNetworks
    }

    private fun list(): JsonObject {
        val networks =
            if (Build.VERSION.SDK_INT >= 30) {
                val pattern = Regex("""^\s*(\d+)\s+(.+?)\s+(\S+)\s*$""")
                wifiCommand("list-networks")
                    .lineSequence()
                    .mapNotNull {
                        val fields = pattern.matchEntire(it)?.groupValues ?: return@mapNotNull null
                        obj("networkId" to fields[1].toInt(), "ssid" to fields[2], "security" to fields[3])
                    }.toList()
            } else {
                savedNetworks().map { obj("networkId" to it.networkId, "ssid" to it.SSID.trim('"')) }
            }
        return obj("networks" to networks)
    }

    private fun connect(
        p: JsonObject,
        join: Boolean,
    ): JsonObject {
        val ssid = p.text("ssid")
        require(ssid.toByteArray().size in 1..32 && !ssid.startsWith('-') && ssid.none(Char::isISOControl))
        val security = p.text("security", "open")
        require(security in setOf("open", "wpa2", "wpa3", "owe"))
        val password = p.text("password", "")
        val hasPassword = security in setOf("wpa2", "wpa3")
        require(if (hasPassword) password.length in 8..63 && password.none(Char::isISOControl) else password.isEmpty())
        if (Build.VERSION.SDK_INT >= 30) {
            val args = mutableListOf(if (join) "connect-network" else "add-network", ssid, security)
            if (hasPassword) args.add(password)
            wifiCommand(*args.toTypedArray())
        } else {
            if (security == "wpa3" || security == "owe") throw Rejection("WIFI_SECURITY_UNSUPPORTED")
            val config =
                WifiConfiguration().apply {
                    SSID = org.json.JSONObject.quote(ssid)
                    if (hasPassword) {
                        preSharedKey = org.json.JSONObject.quote(password)
                    } else {
                        allowedKeyManagement.set(WifiConfiguration.KeyMgmt.NONE)
                    }
                }
            val id = wifi.addNetwork(config)
            if (id < 0 || (join && !wifi.enableNetwork(id, true))) throw Rejection("WIFI_REJECTED")
        }
        return obj("accepted" to true)
    }
}

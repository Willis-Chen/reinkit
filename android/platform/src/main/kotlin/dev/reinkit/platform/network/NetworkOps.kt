package dev.reinkit.platform.network

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.wifi.WifiManager
import android.os.IBinder
import com.google.gson.JsonObject
import dev.reinkit.platform.obj
import dev.reinkit.platform.text
import java.net.HttpURLConnection
import java.net.URI

/** Runs with the Companion identity. Exposes network summaries only, never credentials. */
object NetworkOps {
    fun invoke(
        context: Context,
        name: String,
        p: JsonObject,
        owner: IBinder,
    ): JsonObject {
        val app = context.applicationContext
        return when (name) {
            "network.status" -> status(app)
            "network.check" -> checkHttp(p)
            "network.tether.prepare" -> TetherGrant.prepare(owner, p)
            "network.tether.status" -> TetherGrant.status()
            "network.tether.stop" -> TetherGrant.stop(owner, p)
            "network.tether.renew" -> TetherGrant.renew(owner, p)
            else -> throw UnsupportedOperationException()
        }
    }

    private fun status(app: Context): JsonObject {
        if (app.checkSelfPermission(android.Manifest.permission.ACCESS_NETWORK_STATE) !=
            android.content.pm.PackageManager.PERMISSION_GRANTED
        ) {
            throw SecurityException("Network state access denied")
        }
        val cm = checkNotNull(app.getSystemService(ConnectivityManager::class.java))
        val network = cm.activeNetwork
        val caps = cm.getNetworkCapabilities(network)
        val links = cm.getLinkProperties(network)

        fun on(type: Int) = caps?.hasTransport(type) == true
        return obj(
            "connected" to (network != null),
            "internet" to (caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true),
            "validated" to (caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) == true),
            "metered" to cm.isActiveNetworkMetered,
            "vpn" to on(NetworkCapabilities.TRANSPORT_VPN),
            "wifi" to on(NetworkCapabilities.TRANSPORT_WIFI),
            "cellular" to on(NetworkCapabilities.TRANSPORT_CELLULAR),
            "ethernet" to on(NetworkCapabilities.TRANSPORT_ETHERNET),
            "interface" to links?.interfaceName,
            "addresses" to links?.linkAddresses?.map { it.address.hostAddress },
            "dns" to links?.dnsServers?.map { it.hostAddress },
            "proxyHost" to links?.httpProxy?.host,
            "proxyPort" to links?.httpProxy?.port,
            "wifiEnabled" to app.getSystemService(WifiManager::class.java)?.isWifiEnabled,
        )
    }

    private fun checkHttp(p: JsonObject): JsonObject {
        val url = URI(p.text("url"))
        require(url.scheme in setOf("http", "https") && url.host != null && url.userInfo == null && url.fragment == null)
        val method = p.text("method", "HEAD")
        require(method == "GET" || method == "HEAD")
        val start = android.os.SystemClock.elapsedRealtime()
        val http = url.toURL().openConnection() as HttpURLConnection
        try {
            http.requestMethod = method
            http.connectTimeout = 4000
            http.readTimeout = 4000
            http.instanceFollowRedirects = false
            http.useCaches = false
            val code = http.responseCode
            return obj(
                "reachable" to (code in 100..599),
                "status" to code,
                "elapsedMs" to (android.os.SystemClock.elapsedRealtime() - start),
            )
        } catch (e: java.io.IOException) {
            return obj("reachable" to false, "reason" to e.javaClass.simpleName)
        } finally {
            http.disconnect()
        }
    }
}

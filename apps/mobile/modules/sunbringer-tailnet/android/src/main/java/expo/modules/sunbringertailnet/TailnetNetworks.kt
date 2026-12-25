package expo.modules.sunbringertailnet

import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import tailnet.Tailnet
import java.net.NetworkInterface
import java.net.SocketException

internal class TailnetNetworks(
  private val connectivity: ConnectivityManager
) : ConnectivityManager.NetworkCallback() {
  private var registered = false
  private var current: Network? = null

  @Synchronized
  @Suppress("TooGenericExceptionCaught") // Unregister callback before rethrowing any failure.
  fun start() {
    connectivity.registerDefaultNetworkCallback(this)
    registered = true
    try {
      current = connectivity.activeNetwork
      publish(current?.let(connectivity::getLinkProperties))
    } catch (error: Exception) {
      stop()
      throw error
    }
  }

  @Synchronized
  fun stop() {
    if (registered) connectivity.unregisterNetworkCallback(this)
    registered = false
  }

  @Synchronized
  override fun onLinkPropertiesChanged(network: Network, linkProperties: LinkProperties) {
    if (!registered) return
    current = network
    update(linkProperties)
  }

  @Synchronized
  override fun onLost(network: Network) {
    if (!registered || current != network) return
    current = null
    update(null)
  }

  @Suppress("TooGenericExceptionCaught") // gobind throws Exception; do not crash callbacks.
  private fun update(properties: LinkProperties?) {
    try {
      publish(properties)
    } catch (error: Exception) {
      Log.w("SunbringerTailnet", "Could not update the tailnet network interfaces", error)
    }
  }

  private fun publish(properties: LinkProperties?) {
    val interfaces = JSONArray()
    for (net in NetworkInterface.getNetworkInterfaces()?.toList().orEmpty()) {
      try {
        interfaces.put(
          JSONObject().apply {
            put("name", net.name)
            put("index", net.index)
            put("mtu", net.mtu)
            put("up", net.isUp)
            put("loopback", net.isLoopback)
            put("multicast", net.supportsMulticast())
            put(
              "addresses",
              JSONArray(
                net.interfaceAddresses.mapNotNull { address ->
                  address.address
                    ?.hostAddress
                    ?.substringBefore('%')
                    ?.let { "$it/${address.networkPrefixLength}" }
                },
              ),
            )
          },
        )
      } catch (_: SocketException) {
        // An interface can disappear while switching networks.
      }
    }
    val gateway =
      properties
        ?.routes
        ?.firstOrNull {
          it.isDefaultRoute && it.gateway?.isAnyLocalAddress == false
        }
        ?.gateway
    Tailnet.updateAndroidNetwork(
      JSONObject()
        .apply {
          put("interfaces", interfaces)
          put("defaultInterface", properties?.interfaceName.orEmpty())
          put("gateway", gateway?.hostAddress?.substringBefore('%').orEmpty())
          put(
            "dnsServers",
            JSONArray(properties?.dnsServers.orEmpty().mapNotNull { it.hostAddress }),
          )
        }
        .toString(),
    )
  }
}

package expo.modules.sunbringertailnet

import android.net.ConnectivityManager
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import go.Seq
import org.json.JSONArray
import org.json.JSONObject
import tailnet.Tailnet
import java.io.File

class SunbringerTailnetModule : Module() {
  private var networks: TailnetNetworks? = null

  override fun definition() = ModuleDefinition {
    Name("SunbringerTailnet")

    val networkQueue = appContext.backgroundCoroutineScope
    AsyncFunction("start") { controlURL: String -> start(controlURL) }.runOnQueue(networkQueue)

    AsyncFunction("status") {
      JSONObject(Tailnet.status()).toStringMap()
    }.runOnQueue(networkQueue)

    AsyncFunction("stop") { stop() }.runOnQueue(networkQueue)

    OnDestroy { stopMonitoring() }

    AsyncFunction("discover") {
      val services = JSONArray(Tailnet.discover())
      List(services.length()) { services.getJSONObject(it).toStringMap() }
    }.runOnQueue(networkQueue)

    AsyncFunction("openRoute") { routeId: String ->
      Tailnet.openRoute(routeId)
    }.runOnQueue(networkQueue)
  }

  @Synchronized
  @Suppress("TooGenericExceptionCaught") // gobind throws Exception; unwind before rethrowing.
  private fun start(controlURL: String) {
    val context = requireNotNull(appContext.reactContext).applicationContext
    Seq.setContext(context)
    val previous = networks
    if (previous == null) {
      val connectivity = requireNotNull(context.getSystemService(ConnectivityManager::class.java))
      networks = TailnetNetworks(connectivity).also { it.start() }
    }
    try {
      Tailnet.start(File(context.noBackupFilesDir, "tailnet").absolutePath, controlURL)
    } catch (error: Exception) {
      if (previous == null) stopMonitoring()
      throw error
    }
  }

  @Synchronized
  private fun stop() {
    try {
      Tailnet.stop()
    } finally {
      stopMonitoring()
    }
  }

  @Synchronized
  private fun stopMonitoring() {
    networks?.stop()
    networks = null
  }
}

private fun JSONObject.toStringMap() = keys().asSequence().associateWith { getString(it) }

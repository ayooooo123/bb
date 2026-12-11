package expo.modules.bbholepunchp2p

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import org.json.JSONObject
import to.holepunch.bare.kit.Ipc
import to.holepunch.bare.kit.Worklet
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.charset.StandardCharsets
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Runs a singleton Holepunch Bare worklet (`bb-p2p-worklet.bundle`) that manages HyperDHT
 * loopback TCP tunnels (`127.0.0.1:<port>`) over a 9-byte big-endian binary IPC protocol.
 */
class BbHolepunchP2pModule : Module() {
  private val lock = Any()
  private var scope: CoroutineScope? = null
  private var worklet: Worklet? = null
  private var ipc: Ipc? = null
  private var writeQueue: Channel<ByteArray>? = null
  private var connectivityManager: ConnectivityManager? = null
  private var networkCallback: ConnectivityManager.NetworkCallback? = null
  private val hasSeenInitialNetwork = AtomicBoolean(false)

  override fun definition() = ModuleDefinition {
    Name("BbHolepunchP2p")

    Events("onTunnelEvent")

    Function("isAvailable") {
      hasBundledWorklet()
    }

    Function("warmup") {
      val context = appContext.reactContext
      if (context != null && hasBundledWorklet()) {
        synchronized(lock) {
          ensureStartedLocked(context)
          sendIpcFrameLocked(OP_WARMUP, 0, ByteArray(0))
        }
      }
    }

    Function("startTunnel") {
      tunnelId: Int,
      serverPublicKey: String,
      pairingSecret: String?,
      localPort: Int,
      deviceName: String? ->
      if (tunnelId <= 0) {
        throw IllegalArgumentException("tunnelId must be a positive integer")
      }
      if (!CANONICAL_KEY_REGEX.matches(serverPublicKey)) {
        throw IllegalArgumentException("Expected canonical 43-char base64url Ed25519 public key")
      }
      if (localPort < 0 || localPort > 65535) {
        throw IllegalArgumentException("localPort must be in range 0..65535")
      }
      val payload = JSONObject().apply {
        put("serverPublicKey", serverPublicKey)
        put("localPort", localPort)
        if (!pairingSecret.isNullOrEmpty()) {
          put("pairingSecret", pairingSecret)
        }
        if (!deviceName.isNullOrBlank()) {
          put("deviceName", deviceName.trim())
        }
      }
      sendIpcFrame(
        OP_START_TUNNEL,
        tunnelId,
        payload.toString().toByteArray(StandardCharsets.UTF_8)
      )
    }

    Function("stopTunnel") { tunnelId: Int ->
      synchronized(lock) {
        if (ipc != null && tunnelId > 0) {
          sendIpcFrameLocked(OP_STOP_TUNNEL, tunnelId, ByteArray(0))
        }
      }
    }

    Function("suspend") {
      synchronized(lock) {
        if (ipc != null) {
          sendIpcFrameLocked(OP_SUSPEND, 0, ByteArray(0))
        }
      }
    }

    Function("resume") {
      synchronized(lock) {
        if (ipc != null) {
          sendIpcFrameLocked(OP_RESUME, 0, ByteArray(0))
        }
      }
    }

    Function("networkChanged") {
      synchronized(lock) {
        if (ipc != null) {
          sendIpcFrameLocked(OP_NETWORK_CHANGED, 0, ByteArray(0))
        }
      }
    }

    Function("setRelayThrough") { relayKey: String? ->
      val bytes = if (relayKey.isNullOrBlank()) {
        ByteArray(0)
      } else {
        relayKey.trim().toByteArray(StandardCharsets.UTF_8)
      }
      sendIpcFrame(OP_SET_RELAY_THROUGH, 0, bytes)
    }

    OnDestroy {
      stopWorklet()
    }
  }

  private fun hasBundledWorklet(): Boolean {
    val context = appContext.reactContext ?: return false
    return try {
      context.assets.open(BUNDLE_ASSET_NAME).use { true }
    } catch (_: Throwable) {
      false
    }
  }

  private fun ensureStartedLocked(context: Context): Ipc {
    ipc?.let { return it }
    val app = context.applicationContext
    val bundle = app.assets.open(BUNDLE_ASSET_NAME).use { it.readBytes() }
    val kit = Worklet(app)
    val channel = Ipc(kit)
    kit.start("/$BUNDLE_ASSET_NAME", bundle, listOf(app.filesDir.path))
    val newScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    val queue = Channel<ByteArray>(Channel.UNLIMITED)
    worklet = kit
    ipc = channel
    scope = newScope
    writeQueue = queue
    registerNetworkCallbackLocked(app)
    newScope.launch {
      try {
        for (frame in queue) {
          channel.write(frame)
        }
      } catch (_: Throwable) {
        // Worklet stopped.
      }
    }
    newScope.launch {
      readIpcLoop(channel)
    }
    return channel
  }

  private fun registerNetworkCallbackLocked(app: Context) {
    if (networkCallback != null) return
    val cm = app.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
    hasSeenInitialNetwork.set(false)
    val callback = object : ConnectivityManager.NetworkCallback() {
      override fun onAvailable(network: Network) {
        if (!hasSeenInitialNetwork.compareAndSet(false, true)) {
          synchronized(lock) {
            if (ipc != null) {
              sendIpcFrameLocked(OP_NETWORK_CHANGED, 0, ByteArray(0))
            }
          }
          sendEvent(
            "onTunnelEvent",
            mapOf(
              "type" to "network-changed",
              "tunnelId" to 0,
              "status" to "reconnecting"
            )
          )
        }
      }
    }
    val registered = runCatching {
      cm.registerDefaultNetworkCallback(callback)
      true
    }.getOrDefault(false)
    if (registered) {
      connectivityManager = cm
      networkCallback = callback
    }
  }

  private fun sendIpcFrame(op: Byte, tunnelId: Int, payload: ByteArray) {
    val context = appContext.reactContext ?: throw IllegalStateException("React context unavailable")
    synchronized(lock) {
      ensureStartedLocked(context)
      sendIpcFrameLocked(op, tunnelId, payload)
    }
  }

  private fun sendIpcFrameLocked(op: Byte, tunnelId: Int, payload: ByteArray) {
    val queue = writeQueue ?: return
    val frame = ByteBuffer.allocate(IPC_HEADER_BYTES + payload.size).order(ByteOrder.BIG_ENDIAN)
    frame.put(op)
    frame.putInt(tunnelId)
    frame.putInt(payload.size)
    frame.put(payload)
    queue.trySend(frame.array())
  }

  private suspend fun readIpcLoop(channel: Ipc) {
    var acc = ByteArray(16 * 1024)
    var readPos = 0
    var writePos = 0
    try {
      channel.data.collect { chunk ->
        val needed = writePos - readPos + chunk.size
        if (needed > acc.size) {
          var nextCap = acc.size * 2
          while (nextCap < needed) {
            nextCap *= 2
          }
          val grown = ByteArray(nextCap)
          System.arraycopy(acc, readPos, grown, 0, writePos - readPos)
          writePos -= readPos
          readPos = 0
          acc = grown
        } else if (acc.size - writePos < chunk.size) {
          val remaining = writePos - readPos
          if (remaining > 0) {
            System.arraycopy(acc, readPos, acc, 0, remaining)
          }
          writePos = remaining
          readPos = 0
        }
        System.arraycopy(chunk, 0, acc, writePos, chunk.size)
        writePos += chunk.size

        while (writePos - readPos >= IPC_HEADER_BYTES) {
          val view = ByteBuffer.wrap(acc, readPos, IPC_HEADER_BYTES).order(ByteOrder.BIG_ENDIAN)
          val op = view.get()
          val tunnelId = view.getInt()
          val payloadLen = view.getInt()
          if (payloadLen < 0 || payloadLen > MAX_IPC_PAYLOAD_BYTES) {
            readPos = 0
            writePos = 0
            break
          }
          if (writePos - readPos < IPC_HEADER_BYTES + payloadLen) {
            break
          }
          val payloadStart = readPos + IPC_HEADER_BYTES
          val payload = acc.copyOfRange(payloadStart, payloadStart + payloadLen)
          readPos = payloadStart + payloadLen
          dispatchEvent(op, tunnelId, payload)
        }
        if (readPos == writePos) {
          readPos = 0
          writePos = 0
        }
      }
    } catch (_: Throwable) {
      // Worklet stopped.
    }
  }

  private fun parseJsonObject(payload: ByteArray): JSONObject? {
    if (payload.isEmpty()) return null
    return runCatching {
      JSONObject(String(payload, StandardCharsets.UTF_8))
    }.getOrNull()
  }

  private fun dispatchEvent(op: Byte, tunnelId: Int, payload: ByteArray) {
    val json = parseJsonObject(payload)
    val event: MutableMap<String, Any?> = when (op) {
      EVT_TUNNEL_READY -> mutableMapOf<String, Any?>(
        "type" to "ready",
        "tunnelId" to tunnelId,
        "status" to (json?.optString("status", "ready") ?: "ready"),
        "port" to (json?.optInt("port", 0) ?: 0),
        "clientPublicKey" to (json?.optString("clientPublicKey", "") ?: ""),
        "deviceId" to (json?.optString("deviceId", "") ?: "")
      )
      EVT_TUNNEL_STATUS -> mutableMapOf<String, Any?>(
        "type" to "status",
        "tunnelId" to tunnelId,
        "status" to (json?.optString("status", "closed") ?: "closed")
      ).apply {
        if (json != null) {
          if (json.has("port")) put("port", json.optInt("port", 0))
          if (json.has("clientPublicKey")) put("clientPublicKey", json.optString("clientPublicKey", ""))
          if (json.has("reason")) put("reason", json.optString("reason", ""))
          if (json.has("code")) put("code", json.optString("code", ""))
        }
      }
      EVT_TUNNEL_ERROR -> mutableMapOf<String, Any?>(
        "type" to "error",
        "tunnelId" to tunnelId,
        "status" to "error",
        "message" to (json?.optString("message", "P2P tunnel error") ?: "P2P tunnel error")
      ).apply {
        if (json != null) {
          if (json.has("code")) put("code", json.optString("code", ""))
          if (json.has("fatal")) put("fatal", json.optBoolean("fatal", false))
        }
      }
      EVT_WORKLET_READY -> mutableMapOf<String, Any?>(
        "type" to "worklet-ready",
        "tunnelId" to 0,
        "status" to "ready",
        "clientPublicKey" to (json?.optString("clientPublicKey", "") ?: "")
      )
      else -> return
    }
    sendEvent("onTunnelEvent", event)
  }

  private fun stopWorklet() {
    synchronized(lock) {
      val cm = connectivityManager
      val cb = networkCallback
      connectivityManager = null
      networkCallback = null
      if (cm != null && cb != null) {
        runCatching { cm.unregisterNetworkCallback(cb) }
      }
      writeQueue?.close()
      writeQueue = null
      runCatching { worklet?.terminate() }
      runCatching { ipc?.close() }
      scope?.cancel()
      worklet = null
      ipc = null
      scope = null
    }
  }

  private companion object {
    const val BUNDLE_ASSET_NAME = "bb-p2p-worklet.bundle"
    const val IPC_HEADER_BYTES = 9
    const val MAX_IPC_PAYLOAD_BYTES = 1 * 1024 * 1024

    val CANONICAL_KEY_REGEX = Regex("^[A-Za-z0-9_-]{43}$")

    const val OP_WARMUP: Byte = 0x01
    const val OP_START_TUNNEL: Byte = 0x02
    const val OP_STOP_TUNNEL: Byte = 0x03
    const val OP_SUSPEND: Byte = 0x04
    const val OP_RESUME: Byte = 0x05
    const val OP_NETWORK_CHANGED: Byte = 0x06
    const val OP_SET_RELAY_THROUGH: Byte = 0x07

    const val EVT_TUNNEL_READY: Byte = 0x11
    const val EVT_TUNNEL_STATUS: Byte = 0x12
    const val EVT_TUNNEL_ERROR: Byte = 0x13
    const val EVT_WORKLET_READY: Byte = 0x14
  }
}

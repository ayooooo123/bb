package expo.modules.bbholepunchp2p

import android.app.Activity
import android.app.Application
import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONObject
import to.holepunch.bare.kit.Ipc
import to.holepunch.bare.kit.Worklet
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.charset.StandardCharsets
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Runs a singleton Holepunch Bare worklet (`bb-p2p-worklet.bundle`) that manages HyperDHT
 * loopback TCP tunnels (`127.0.0.1:<port>`) over a bounded 9-byte big-endian binary IPC protocol.
 *
 * Background suspend coordination runs natively via [Application.ActivityLifecycleCallbacks] and a
 * cancellable [Dispatchers.Default] coroutine timer (default 15,000 ms; `0` suspends immediately on
 * background entry) so HyperDHT suspends even while React Native's JS runtime is paused.
 *
 * This in-process timer is best-effort under Android's cached-app freezer: without a foreground
 * service, Android may freeze a cached process around ~10s; if frozen before the timer fires, the
 * remote server's heartbeat reaper cleanly drops the idle peer connection.
 */
class BbHolepunchP2pModule : Module() {
  private val lock = Any()
  private val timerScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
  private var scope: CoroutineScope? = null
  private var worklet: Worklet? = null
  private var ipc: Ipc? = null
  private var writeQueue: Channel<ByteArray>? = null
  private var connectivityManager: ConnectivityManager? = null
  private var networkCallback: ConnectivityManager.NetworkCallback? = null
  private var registeredApplication: Application? = null
  private var activityLifecycleCallbacks: Application.ActivityLifecycleCallbacks? = null
  private var processLifecycleObserver: LifecycleEventObserver? = null
  private var destroyed: Boolean = false
  private val hasSeenInitialNetwork = AtomicBoolean(false)

  private val backgroundSuspendCoordinator: BackgroundSuspendCoordinator =
    BackgroundSuspendCoordinator(
      lock = lock,
      clock = MonotonicClock { SystemClock.elapsedRealtime() },
      scheduler = TimerScheduler { delayMs, task ->
        val job = timerScope.launch {
          if (delayMs > 0L) {
            delay(delayMs)
          }
          task()
        }
        CancellableTimer { job.cancel() }
      },
      callbacks = object : BackgroundSuspendCallbacks {
        override fun sendSuspend(workletGeneration: Long, lifecycleSeq: Long): Boolean {
          if (backgroundSuspendCoordinator.currentWorkletGeneration != workletGeneration || ipc == null) {
            return false
          }
          val payload = encodeLifecycleSeqPayload(lifecycleSeq)
          return runCatching {
            sendIpcFrameLocked(OP_SUSPEND, 0, payload)
            backgroundSuspendCoordinator.currentWorkletGeneration == workletGeneration && ipc != null
          }.getOrDefault(false)
        }

        override fun sendResume(workletGeneration: Long, lifecycleSeq: Long): Boolean {
          if (backgroundSuspendCoordinator.currentWorkletGeneration != workletGeneration || ipc == null) {
            return false
          }
          val payload = encodeLifecycleSeqPayload(lifecycleSeq)
          return runCatching {
            sendIpcFrameLocked(OP_RESUME, 0, payload)
            backgroundSuspendCoordinator.currentWorkletGeneration == workletGeneration && ipc != null
          }.getOrDefault(false)
        }
      }
    )

  override fun definition() = ModuleDefinition {
    Name("BbHolepunchP2p")

    Events("onTunnelEvent")

    Constant("handlesBackgroundSuspendNatively") {
      true
    }

    OnCreate {
      val context = appContext.reactContext
      if (context != null) {
        ensureActivityLifecycleRegistered(context)
      }
    }

    Function("isAvailable") {
      hasBundledWorklet()
    }

    Function("setBackgroundSuspendGraceMs") { graceMs: Double ->
      backgroundSuspendCoordinator.setBackgroundSuspendGraceMs(graceMs)
    }

    Function("warmup") {
      val context = appContext.reactContext
      if (context != null && hasBundledWorklet()) {
        ensureActivityLifecycleRegistered(context)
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
      val payloadBytes = payload.toString().toByteArray(StandardCharsets.UTF_8)
      if (payloadBytes.size > MAX_IPC_PAYLOAD_BYTES) {
        throw IllegalArgumentException(
          "IPC payload length ${payloadBytes.size} exceeds $MAX_IPC_PAYLOAD_BYTES"
        )
      }
      val context = appContext.reactContext ?: throw IllegalStateException("React context unavailable")
      ensureActivityLifecycleRegistered(context)
      synchronized(lock) {
        ensureStartedLocked(context)
        backgroundSuspendCoordinator.enforceBackgroundDeadlineBeforeStartLocked()
        val workletGeneration = backgroundSuspendCoordinator.currentWorkletGeneration
        val deferred = backgroundSuspendCoordinator.isSuspendedLocked()
        val lifecycleSeq = backgroundSuspendCoordinator.currentLifecycleSeqLocked()
        sendIpcFrameLocked(OP_START_TUNNEL, tunnelId, payloadBytes)
        mapOf(
          "workletGeneration" to workletGeneration.toDouble(),
          "deferred" to deferred,
          "lifecycleSeq" to lifecycleSeq.toDouble()
        )
      }
    }

    Function("stopTunnel") { tunnelId: Int ->
      synchronized(lock) {
        if (ipc != null && tunnelId > 0) {
          sendIpcFrameLocked(OP_STOP_TUNNEL, tunnelId, ByteArray(0))
        }
      }
    }

    Function("suspend") {
      backgroundSuspendCoordinator.onJsSuspend()
    }

    Function("resume") {
      backgroundSuspendCoordinator.onJsResume()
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
      synchronized(lock) {
        destroyed = true
      }
      unregisterActivityLifecycleCallbacks()
      backgroundSuspendCoordinator.destroy()
      timerScope.cancel()
      stopWorklet(emitFatal = false, reason = null)
    }
  }

  private fun encodeLifecycleSeqPayload(lifecycleSeq: Long): ByteArray {
    return JSONObject()
      .put("lifecycleSeq", lifecycleSeq)
      .toString()
      .toByteArray(StandardCharsets.UTF_8)
  }

  private fun sampleInitialVisibilityOnMainThread(): InitialVisibility {
    val currentActivity = appContext.currentActivity
    if (currentActivity != null && !currentActivity.isFinishing && !currentActivity.isDestroyed) {
      val lifecycleOwner = currentActivity as? LifecycleOwner
      val started = lifecycleOwner?.lifecycle?.currentState?.isAtLeast(Lifecycle.State.STARTED)
        ?: runCatching {
          ProcessLifecycleOwner.get().lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)
        }.getOrDefault(false)
      return if (started) {
        InitialVisibility(System.identityHashCode(currentActivity), true)
      } else {
        InitialVisibility(null, false)
      }
    }
    val processForeground = runCatching {
      ProcessLifecycleOwner.get().lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)
    }.getOrDefault(false)
    return InitialVisibility(null, processForeground)
  }

  private fun ensureActivityLifecycleRegistered(context: Context) {
    val shouldSkip = synchronized(lock) { destroyed || activityLifecycleCallbacks != null }
    if (shouldSkip) return
    val app = context.applicationContext as? Application ?: return
    val attachOnMainThread = {
      synchronized(lock) {
        if (!destroyed && activityLifecycleCallbacks == null) {
          val callbacks = object : Application.ActivityLifecycleCallbacks {
            override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = Unit

            override fun onActivityStarted(activity: Activity) {
              backgroundSuspendCoordinator.onActivityStarted(System.identityHashCode(activity))
            }

            override fun onActivityResumed(activity: Activity) = Unit

            override fun onActivityPaused(activity: Activity) = Unit

            override fun onActivityStopped(activity: Activity) {
              backgroundSuspendCoordinator.onActivityStopped(
                System.identityHashCode(activity),
                activity.isChangingConfigurations
              )
            }

            override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit

            override fun onActivityDestroyed(activity: Activity) = Unit
          }
          val processObserver = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_STOP) {
              backgroundSuspendCoordinator.onProcessBackgrounded()
            }
          }
          backgroundSuspendCoordinator.attachVisibilityObserver {
            app.registerActivityLifecycleCallbacks(callbacks)
            registeredApplication = app
            activityLifecycleCallbacks = callbacks
            runCatching {
              ProcessLifecycleOwner.get().lifecycle.addObserver(processObserver)
              processLifecycleObserver = processObserver
            }
            sampleInitialVisibilityOnMainThread()
          }
        }
      }
    }
    if (Looper.myLooper() == Looper.getMainLooper()) {
      attachOnMainThread()
      return
    }
    val latch = CountDownLatch(1)
    val posted = Handler(Looper.getMainLooper()).post {
      try {
        attachOnMainThread()
      } finally {
        latch.countDown()
      }
    }
    if (posted) {
      runCatching {
        latch.await(MAIN_THREAD_VISIBILITY_TIMEOUT_MS, TimeUnit.MILLISECONDS)
      }
    }
  }

  private fun unregisterActivityLifecycleCallbacks() {
    val app: Application?
    val callbacks: Application.ActivityLifecycleCallbacks?
    val processObserver: LifecycleEventObserver?
    synchronized(lock) {
      app = registeredApplication
      callbacks = activityLifecycleCallbacks
      processObserver = processLifecycleObserver
      registeredApplication = null
      activityLifecycleCallbacks = null
      processLifecycleObserver = null
    }
    if (app != null && callbacks != null) {
      runCatching { app.unregisterActivityLifecycleCallbacks(callbacks) }
    }
    if (processObserver != null) {
      val removeObserver = {
        runCatching {
          ProcessLifecycleOwner.get().lifecycle.removeObserver(processObserver)
        }
      }
      if (Looper.myLooper() == Looper.getMainLooper()) {
        removeObserver()
      } else {
        Handler(Looper.getMainLooper()).post { removeObserver() }
      }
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

  private fun ensureStartedLocked(context: Context) {
    if (ipc != null) return
    val app = context.applicationContext
    val bundle = app.assets.open(BUNDLE_ASSET_NAME).use { it.readBytes() }
    val kit = Worklet(app)
    val channel = try {
      Ipc(kit)
    } catch (error: Throwable) {
      runCatching { kit.close() }
      throw error
    }
    try {
      kit.start("/$BUNDLE_ASSET_NAME", bundle, listOf(app.filesDir.path))
    } catch (error: Throwable) {
      runCatching { channel.close() }
      runCatching { kit.close() }
      throw error
    }
    val newScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    val queue = Channel<ByteArray>(MAX_IPC_WRITE_QUEUE_FRAMES)
    worklet = kit
    ipc = channel
    scope = newScope
    writeQueue = queue
    registerNetworkCallbackLocked(app)
    val workletGeneration = backgroundSuspendCoordinator.onWorkletStartedLocked()
    newScope.launch {
      try {
        for (frame in queue) {
          channel.write(frame)
        }
      } catch (_: Throwable) {
        handleWorkletTerminated(channel, workletGeneration, "worklet_ipc_write_failed")
      }
    }
    newScope.launch {
      readIpcLoop(channel, workletGeneration)
    }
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
    if (payload.size > MAX_IPC_PAYLOAD_BYTES) {
      throw IllegalArgumentException(
        "IPC payload length ${payload.size} exceeds $MAX_IPC_PAYLOAD_BYTES"
      )
    }
    val context = appContext.reactContext ?: throw IllegalStateException("React context unavailable")
    ensureActivityLifecycleRegistered(context)
    synchronized(lock) {
      ensureStartedLocked(context)
      sendIpcFrameLocked(op, tunnelId, payload)
    }
  }

  private fun sendIpcFrameLocked(op: Byte, tunnelId: Int, payload: ByteArray) {
    if (payload.size > MAX_IPC_PAYLOAD_BYTES) {
      throw IllegalArgumentException(
        "IPC payload length ${payload.size} exceeds $MAX_IPC_PAYLOAD_BYTES"
      )
    }
    val queue = writeQueue ?: throw IllegalStateException("P2P worklet IPC is not running")
    val frame = ByteBuffer.allocate(IPC_HEADER_BYTES + payload.size).order(ByteOrder.BIG_ENDIAN)
    frame.put(op)
    frame.putInt(tunnelId)
    frame.putInt(payload.size)
    frame.put(payload)
    val offered = queue.trySend(frame.array())
    if (!offered.isSuccess) {
      val currentIpc = ipc
      if (currentIpc != null) {
        val (stoppedGen, stopSeq) = stopWorkletLocked()
        runCatching {
          sendEvent(
            "onTunnelEvent",
            buildMap<String, Any?> {
              put("type", "error")
              put("tunnelId", 0)
              put("status", "error")
              put("code", "ipc_backpressure_overflow")
              put("message", "P2P worklet IPC write queue overflowed; worklet restarted.")
              put("fatal", true)
              if (stoppedGen > 0L) {
                put("workletGeneration", stoppedGen.toDouble())
              }
              if (stopSeq != null) {
                put("lifecycleSeq", stopSeq.toDouble())
              }
            }
          )
        }
      }
      throw IllegalStateException("P2P worklet IPC write queue full or closed")
    }
  }

  private suspend fun readIpcLoop(channel: Ipc, workletGeneration: Long) {
    var acc = ByteArray(16 * 1024)
    var readPos = 0
    var writePos = 0
    var failureCode: String? = null
    try {
      channel.data.collect { chunk ->
        val needed = writePos - readPos + chunk.size
        if (needed > MAX_IPC_BUFFER_BYTES) {
          throw IllegalStateException("IPC read buffer exceeded limit")
        }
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
            throw IllegalStateException("Invalid IPC payload size")
          }
          if (writePos - readPos < IPC_HEADER_BYTES + payloadLen) {
            break
          }
          val payloadStart = readPos + IPC_HEADER_BYTES
          val payload = acc.copyOfRange(payloadStart, payloadStart + payloadLen)
          readPos = payloadStart + payloadLen
          dispatchEvent(channel, workletGeneration, op, tunnelId, payload)
        }
        if (readPos == writePos) {
          readPos = 0
          writePos = 0
        }
      }
      failureCode = "worklet_ipc_closed"
    } catch (_: Throwable) {
      failureCode = "worklet_ipc_read_failed"
    } finally {
      if (failureCode != null) {
        handleWorkletTerminated(channel, workletGeneration, failureCode)
      }
    }
  }

  private fun parseJsonObject(payload: ByteArray): JSONObject? {
    if (payload.isEmpty()) return null
    return runCatching {
      JSONObject(String(payload, StandardCharsets.UTF_8))
    }.getOrNull()
  }

  private fun sanitizePublicErrorCode(raw: String?, fallback: String): String {
    if (raw != null && PUBLIC_ERROR_MESSAGES.containsKey(raw)) {
      return raw
    }
    return fallback
  }

  private fun publicMessageForCode(code: String): String {
    return PUBLIC_ERROR_MESSAGES[code] ?: DEFAULT_TUNNEL_ERROR_MESSAGE
  }

  private fun dispatchEvent(
    channel: Ipc,
    workletGeneration: Long,
    op: Byte,
    tunnelId: Int,
    payload: ByteArray
  ) {
    val json = parseJsonObject(payload)
    if (op == EVT_WORKLET_FATAL) {
      val code = sanitizePublicErrorCode(json?.optString("code", ""), "worklet_fatal")
      val message = publicMessageForCode(code)
      val stopResult = synchronized(lock) {
        if (ipc === channel) {
          true to stopWorkletLocked().second
        } else {
          false to null
        }
      }
      if (stopResult.first) {
        runCatching {
          sendEvent(
            "onTunnelEvent",
            buildMap<String, Any?> {
              put("type", "error")
              put("tunnelId", 0)
              put("status", "error")
              put("code", code)
              put("message", message)
              put("fatal", true)
              put("workletGeneration", workletGeneration.toDouble())
              stopResult.second?.let { put("lifecycleSeq", it.toDouble()) }
            }
          )
        }
      }
      return
    }

    val event: MutableMap<String, Any?> = when (op) {
      EVT_TUNNEL_READY -> mutableMapOf<String, Any?>(
        "type" to "ready",
        "tunnelId" to tunnelId,
        "status" to (json?.optString("status", "ready") ?: "ready"),
        "workletGeneration" to workletGeneration.toDouble(),
        "port" to (json?.optInt("port", 0) ?: 0),
        "clientPublicKey" to (json?.optString("clientPublicKey", "") ?: ""),
        "deviceId" to (json?.optString("deviceId", "") ?: ""),
        "loopbackToken" to (json?.optString("loopbackToken", "") ?: "")
      )
      EVT_TUNNEL_STATUS -> mutableMapOf<String, Any?>(
        "type" to "status",
        "tunnelId" to tunnelId,
        "status" to (json?.optString("status", "closed") ?: "closed"),
        "workletGeneration" to workletGeneration.toDouble()
      ).apply {
        if (json != null) {
          if (json.has("lifecycleSeq")) {
            val seq = json.optLong("lifecycleSeq", 0L)
            if (seq > 0L) {
              put("lifecycleSeq", seq.toDouble())
            }
          }
          if (json.has("port")) put("port", json.optInt("port", 0))
          if (json.has("clientPublicKey")) put("clientPublicKey", json.optString("clientPublicKey", ""))
          if (json.has("code")) {
            val safeCode = sanitizePublicErrorCode(json.optString("code", ""), "tunnel_error")
            put("code", safeCode)
            put("reason", publicMessageForCode(safeCode))
          } else if (json.has("reason")) {
            val safeReason = PUBLIC_ERROR_MESSAGES.values.firstOrNull { it == json.optString("reason", "") }
            if (safeReason != null) {
              put("reason", safeReason)
            }
          }
        }
      }
      EVT_TUNNEL_ERROR -> {
        val code = sanitizePublicErrorCode(json?.optString("code", ""), "tunnel_error")
        mutableMapOf<String, Any?>(
          "type" to "error",
          "tunnelId" to tunnelId,
          "status" to "error",
          "workletGeneration" to workletGeneration.toDouble(),
          "code" to code,
          "message" to publicMessageForCode(code)
        ).apply {
          if (json != null && json.has("fatal")) {
            put("fatal", json.optBoolean("fatal", false))
          }
        }
      }
      EVT_WORKLET_READY -> mutableMapOf<String, Any?>(
        "type" to "worklet-ready",
        "tunnelId" to 0,
        "status" to "ready",
        "workletGeneration" to workletGeneration.toDouble(),
        "clientPublicKey" to (json?.optString("clientPublicKey", "") ?: "")
      )
      else -> return
    }
    runCatching {
      sendEvent("onTunnelEvent", event)
    }
  }

  private fun handleWorkletTerminated(channel: Ipc, workletGeneration: Long, code: String) {
    val safeCode = sanitizePublicErrorCode(code, "worklet_terminated")
    val stopResult = synchronized(lock) {
      if (ipc === channel) {
        true to stopWorkletLocked().second
      } else {
        false to null
      }
    }
    if (stopResult.first) {
      runCatching {
        sendEvent(
          "onTunnelEvent",
          buildMap<String, Any?> {
            put("type", "error")
            put("tunnelId", 0)
            put("status", "error")
            put("code", safeCode)
            put("message", publicMessageForCode(safeCode))
            put("fatal", true)
            put("workletGeneration", workletGeneration.toDouble())
            stopResult.second?.let { put("lifecycleSeq", it.toDouble()) }
          }
        )
      }
    }
  }

  private fun stopWorklet(emitFatal: Boolean, reason: String?) {
    val stopInfo = synchronized(lock) {
      val active = ipc != null || worklet != null
      val (stoppedGen, stopSeq) = stopWorkletLocked()
      Triple(active, stoppedGen, stopSeq)
    }
    if (emitFatal && stopInfo.first && reason != null) {
      runCatching {
        sendEvent(
          "onTunnelEvent",
          buildMap<String, Any?> {
            put("type", "error")
            put("tunnelId", 0)
            put("status", "error")
            put("code", "worklet_terminated")
            put("message", reason)
            put("fatal", true)
            if (stopInfo.second > 0L) {
              put("workletGeneration", stopInfo.second.toDouble())
            }
            stopInfo.third?.let { put("lifecycleSeq", it.toDouble()) }
          }
        )
      }
    }
  }

  private fun stopWorkletLocked(): Pair<Long, Long?> {
    val stoppedGen = backgroundSuspendCoordinator.currentWorkletGeneration
    val stopSeq = if (stoppedGen != 0L) {
      backgroundSuspendCoordinator.onWorkletStoppedLocked(stoppedGen)
    } else {
      null
    }
    val cm = connectivityManager
    val cb = networkCallback
    connectivityManager = null
    networkCallback = null
    if (cm != null && cb != null) {
      runCatching { cm.unregisterNetworkCallback(cb) }
    }
    writeQueue?.close()
    writeQueue = null
    val currentIpc = ipc
    val currentWorklet = worklet
    val currentScope = scope
    ipc = null
    worklet = null
    scope = null
    runCatching { currentIpc?.close() }
    runCatching { currentWorklet?.terminate() }
    runCatching { currentWorklet?.close() }
    currentScope?.cancel()
    return stoppedGen to stopSeq
  }

  private companion object {
    const val BUNDLE_ASSET_NAME = "bb-p2p-worklet.bundle"
    const val IPC_HEADER_BYTES = 9
    const val MAX_IPC_PAYLOAD_BYTES = 256 * 1024
    const val MAX_IPC_BUFFER_BYTES = 512 * 1024
    const val MAX_IPC_WRITE_QUEUE_FRAMES = 64
    const val MAIN_THREAD_VISIBILITY_TIMEOUT_MS = 500L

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
    const val EVT_WORKLET_FATAL: Byte = 0x15

    const val DEFAULT_TUNNEL_ERROR_MESSAGE = "P2P tunnel error."

    val PUBLIC_ERROR_MESSAGES: Map<String, String> = mapOf(
      "worklet_uncaught_exception" to "P2P worklet encountered an unexpected error.",
      "worklet_unhandled_rejection" to "P2P worklet encountered an unhandled error.",
      "worklet_startup_failed" to "P2P worklet failed to start.",
      "worklet_fatal" to "P2P worklet terminated unexpectedly.",
      "worklet_terminated" to "P2P worklet terminated unexpectedly.",
      "worklet_ipc_write_failed" to "P2P worklet IPC write failed.",
      "worklet_ipc_read_failed" to "P2P worklet IPC read failed.",
      "worklet_ipc_closed" to "P2P worklet IPC closed unexpectedly.",
      "ipc_backpressure_overflow" to "P2P worklet IPC write queue overflowed.",
      "invalid_payload" to "Invalid P2P tunnel request.",
      "invalid_server_key" to "Invalid P2P server key.",
      "timeout" to "Timed out opening P2P tunnel.",
      "dht_error" to "P2P network initialization failed.",
      "stream_error" to "P2P peer connection failed.",
      "connection_closed" to "P2P connection closed.",
      "wire_fault" to "P2P protocol error.",
      "auth_send_failed" to "Failed to send P2P authentication request.",
      "ctrl_closed" to "P2P control channel closed.",
      "ctrl_destroyed" to "P2P control channel closed.",
      "ctrl_unavailable" to "P2P control channel unavailable.",
      "invalid_auth_response" to "Invalid authentication response from peer.",
      "invalid_token" to "P2P pairing code is invalid or expired.",
      "unauthorized" to "This device is not authorized by the P2P host.",
      "pairing_disabled" to "P2P pairing is not currently active on the host.",
      "rate_limited" to "Too many P2P pairing attempts; try again later.",
      "device_revoked" to "This device has been revoked by the P2P host.",
      "protocol_mismatch" to "Incompatible P2P protocol version.",
      "auth_failed" to "Peer authentication rejected.",
      "tcp_mux_closed" to "P2P tunnel stream closed.",
      "tcp_mux_error" to "P2P tunnel stream error.",
      "loopback_bind_failed" to "Failed to start local P2P loopback listener.",
      "pong_send_failed" to "P2P keepalive failed.",
      "network_changed" to "Network changed.",
      "replaced" to "Tunnel replaced.",
      "stopped" to "Tunnel stopped.",
      "engine_destroyed" to "P2P worklet stopped.",
      "tunnel_error" to DEFAULT_TUNNEL_ERROR_MESSAGE
    )
  }
}

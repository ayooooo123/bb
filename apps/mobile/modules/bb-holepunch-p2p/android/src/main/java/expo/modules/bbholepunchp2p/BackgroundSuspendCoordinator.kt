package expo.modules.bbholepunchp2p

import kotlin.math.floor

internal fun interface MonotonicClock {
  fun nowMs(): Long
}

internal fun interface CancellableTimer {
  fun cancel()
}

internal fun interface TimerScheduler {
  fun schedule(delayMs: Long, task: () -> Unit): CancellableTimer
}

internal data class LifecycleEvent(
  val status: String,
  val lifecycleSeq: Long,
  val workletGeneration: Long
)

internal interface BackgroundSuspendCallbacks {
  fun sendSuspend(workletGeneration: Long): Boolean
  fun sendResume(workletGeneration: Long): Boolean
  fun emitLifecycleEvent(event: LifecycleEvent)
}

/**
 * Pure-Kotlin state machine coordinating the Android background P2P suspend grace timer.
 *
 * Tracks started activity visibility, preserves one monotonic background deadline per background
 * transition across worklet starts/restarts and grace updates, and tags engine-level lifecycle
 * acknowledgements with a strictly monotonic [LifecycleEvent.lifecycleSeq].
 *
 * Note: An in-process background timer is best-effort under Android's cached-app freezer; without
 * a foreground service the OS may freeze a cached process around ~10s, in which case the remote
 * server's heartbeat reaper drops the idle peer connection cleanly.
 */
internal class BackgroundSuspendCoordinator(
  private val lock: Any = Any(),
  private val clock: MonotonicClock,
  private val scheduler: TimerScheduler,
  private val callbacks: BackgroundSuspendCallbacks
) {
  private val startedActivityIds = LinkedHashSet<Int>()
  private var configChangeInProgress: Boolean = false
  private var inBackground: Boolean = false
  private var backgroundEnteredAtMs: Long? = null
  private var graceMs: Long = DEFAULT_BACKGROUND_SUSPEND_GRACE_MS

  private var lastWorkletGeneration: Long = 0L
  private var activeWorkletGeneration: Long = 0L
  private var lifecycleSeq: Long = 0L
  private var nativeSuspended: Boolean = false
  private var jsSuspended: Boolean = false

  private var timerGeneration: Long = 0L
  private var pendingTimer: CancellableTimer? = null

  val isInBackground: Boolean
    get() = synchronized(lock) { inBackground }

  val isNativeSuspended: Boolean
    get() = synchronized(lock) { nativeSuspended }

  val startedActivityCount: Int
    get() = synchronized(lock) { startedActivityIds.size }

  val currentWorkletGeneration: Long
    get() = synchronized(lock) { activeWorkletGeneration }

  fun currentGraceMs(): Long = synchronized(lock) { graceMs }

  fun seedStartedActivity(activityId: Int) {
    synchronized(lock) {
      startedActivityIds.add(activityId)
      configChangeInProgress = false
      inBackground = false
      backgroundEnteredAtMs = null
    }
  }

  /**
   * Configures the background suspend grace period in milliseconds.
   *
   * Accepts an exact integer in `0..86_400_000`. A value of `0` suspends immediately on background
   * entry (or immediately if the app is already backgrounded with a running worklet).
   */
  fun setBackgroundSuspendGraceMs(rawGraceMs: Double) {
    val validated = validateGraceMs(rawGraceMs)
    val event = synchronized(lock) {
      graceMs = validated
      if (inBackground && activeWorkletGeneration != 0L && !nativeSuspended && !jsSuspended) {
        reconcileBackgroundDeadlineLocked()
      } else {
        null
      }
    }
    if (event != null) {
      callbacks.emitLifecycleEvent(event)
    }
  }

  fun onActivityStarted(activityId: Int) {
    val event = synchronized(lock) {
      startedActivityIds.add(activityId)
      configChangeInProgress = false
      if (!inBackground) {
        return@synchronized null
      }
      inBackground = false
      backgroundEnteredAtMs = null
      cancelTimerLocked()
      if (nativeSuspended) {
        nativeSuspended = false
        val gen = activeWorkletGeneration
        if (gen != 0L && !jsSuspended && callbacks.sendResume(gen)) {
          nextLifecycleEventLocked(STATUS_RECONNECTING, gen)
        } else {
          null
        }
      } else {
        null
      }
    }
    if (event != null) {
      callbacks.emitLifecycleEvent(event)
    }
  }

  fun onActivityStopped(activityId: Int, isChangingConfigurations: Boolean) {
    val event = synchronized(lock) {
      startedActivityIds.remove(activityId)
      if (startedActivityIds.isNotEmpty()) {
        return@synchronized null
      }
      if (isChangingConfigurations) {
        configChangeInProgress = true
        return@synchronized null
      }
      configChangeInProgress = false
      if (inBackground) {
        return@synchronized null
      }
      inBackground = true
      backgroundEnteredAtMs = clock.nowMs()
      reconcileBackgroundDeadlineLocked()
    }
    if (event != null) {
      callbacks.emitLifecycleEvent(event)
    }
  }

  /**
   * Must be invoked when a new worklet instance starts. Returns the new monotonic worklet
   * generation and any lifecycle event to emit after releasing [lock].
   */
  fun onWorkletStartedLocked(): Pair<Long, LifecycleEvent?> {
    val newGen = ++lastWorkletGeneration
    activeWorkletGeneration = newGen
    nativeSuspended = false
    jsSuspended = false
    cancelTimerLocked()
    val event = if (inBackground) {
      reconcileBackgroundDeadlineLocked()
    } else {
      null
    }
    return newGen to event
  }

  /**
   * Invoked when the active worklet stops/crashes. Preserves [inBackground] and
   * [backgroundEnteredAtMs] so a subsequent restart while still backgrounded honors the original
   * deadline. Returns a new monotonic lifecycle sequence number when an active generation stopped.
   */
  fun onWorkletStoppedLocked(workletGeneration: Long): Long? {
    if (activeWorkletGeneration == 0L || activeWorkletGeneration != workletGeneration) {
      return null
    }
    cancelTimerLocked()
    activeWorkletGeneration = 0L
    nativeSuspended = false
    jsSuspended = false
    return ++lifecycleSeq
  }

  fun onJsSuspend() {
    val event = synchronized(lock) {
      cancelTimerLocked()
      nativeSuspended = false
      val gen = activeWorkletGeneration
      if (gen == 0L) {
        return@synchronized null
      }
      jsSuspended = true
      if (callbacks.sendSuspend(gen)) {
        nextLifecycleEventLocked(STATUS_SUSPENDED, gen)
      } else {
        null
      }
    }
    if (event != null) {
      callbacks.emitLifecycleEvent(event)
    }
  }

  fun onJsResume() {
    val event = synchronized(lock) {
      cancelTimerLocked()
      nativeSuspended = false
      jsSuspended = false
      val gen = activeWorkletGeneration
      if (gen == 0L) {
        return@synchronized null
      }
      if (callbacks.sendResume(gen)) {
        nextLifecycleEventLocked(STATUS_RECONNECTING, gen)
      } else {
        null
      }
    }
    if (event != null) {
      callbacks.emitLifecycleEvent(event)
    }
  }

  fun destroy() {
    synchronized(lock) {
      cancelTimerLocked()
      startedActivityIds.clear()
      configChangeInProgress = false
      inBackground = false
      backgroundEnteredAtMs = null
      activeWorkletGeneration = 0L
      nativeSuspended = false
      jsSuspended = false
    }
  }

  private fun reconcileBackgroundDeadlineLocked(): LifecycleEvent? {
    val targetWorkletGen = activeWorkletGeneration
    if (!inBackground || targetWorkletGen == 0L || nativeSuspended || jsSuspended) {
      return null
    }
    val enteredAt = backgroundEnteredAtMs ?: clock.nowMs().also { backgroundEnteredAtMs = it }
    val elapsedMs = (clock.nowMs() - enteredAt).coerceAtLeast(0L)
    val remainingMs = graceMs - elapsedMs
    cancelTimerLocked()
    if (remainingMs <= 0L) {
      return suspendForBackgroundLocked(targetWorkletGen)
    }
    val expectedTimerGen = timerGeneration
    pendingTimer = scheduler.schedule(remainingMs) {
      onBackgroundTimerFired(targetWorkletGen, expectedTimerGen)
    }
    return null
  }

  private fun onBackgroundTimerFired(targetWorkletGen: Long, expectedTimerGen: Long) {
    val event = synchronized(lock) {
      if (
        timerGeneration != expectedTimerGen ||
        !inBackground ||
        activeWorkletGeneration != targetWorkletGen ||
        targetWorkletGen == 0L ||
        nativeSuspended ||
        jsSuspended
      ) {
        return@synchronized null
      }
      pendingTimer = null
      suspendForBackgroundLocked(targetWorkletGen)
    }
    if (event != null) {
      callbacks.emitLifecycleEvent(event)
    }
  }

  private fun suspendForBackgroundLocked(targetWorkletGen: Long): LifecycleEvent? {
    val sent = callbacks.sendSuspend(targetWorkletGen)
    if (!sent || activeWorkletGeneration != targetWorkletGen) {
      return null
    }
    nativeSuspended = true
    return nextLifecycleEventLocked(STATUS_SUSPENDED, targetWorkletGen)
  }

  private fun cancelTimerLocked() {
    timerGeneration += 1L
    pendingTimer?.cancel()
    pendingTimer = null
  }

  private fun nextLifecycleEventLocked(status: String, workletGeneration: Long): LifecycleEvent {
    val seq = ++lifecycleSeq
    return LifecycleEvent(
      status = status,
      lifecycleSeq = seq,
      workletGeneration = workletGeneration
    )
  }

  companion object {
    const val DEFAULT_BACKGROUND_SUSPEND_GRACE_MS = 15_000L
    const val MAX_BACKGROUND_SUSPEND_GRACE_MS = 86_400_000L
    const val STATUS_SUSPENDED = "suspended"
    const val STATUS_RECONNECTING = "reconnecting"

    fun validateGraceMs(raw: Double): Long {
      if (
        !raw.isFinite() ||
        raw != floor(raw) ||
        raw < 0.0 ||
        raw > MAX_BACKGROUND_SUSPEND_GRACE_MS.toDouble()
      ) {
        throw IllegalArgumentException(
          "backgroundSuspendGraceMs must be a finite integer in range 0..$MAX_BACKGROUND_SUSPEND_GRACE_MS"
        )
      }
      return raw.toLong()
    }
  }
}

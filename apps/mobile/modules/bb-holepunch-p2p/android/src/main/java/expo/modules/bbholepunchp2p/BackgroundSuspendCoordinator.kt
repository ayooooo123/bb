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

internal interface BackgroundSuspendCallbacks {
  fun sendSuspend(workletGeneration: Long, lifecycleSeq: Long): Boolean
  fun sendResume(workletGeneration: Long, lifecycleSeq: Long): Boolean
}

internal data class InitialVisibility(
  val startedActivityId: Int?,
  val initiallyForeground: Boolean
)

/**
 * Pure-Kotlin state machine coordinating the Android background P2P suspend grace timer.
 *
 * Tracks started activity visibility, preserves one monotonic background deadline per background
 * transition across worklet starts/restarts and grace updates, enforces overdue deadlines
 * synchronously before tunnel starts, and allocates strictly monotonic `lifecycleSeq` numbers
 * forwarded over IPC so the worklet itself emits authoritative engine lifecycle acknowledgements.
 *
 * Note: An in-process background timer is best-effort under Android's cached-app freezer; without
 * a foreground service the OS may freeze a cached process around ~10s, in which case the remote
 * server's heartbeat reaper drops the idle peer connection cleanly.
 */
internal class BackgroundSuspendCoordinator(
  private val lock: Any = Any(),
  private val clock: MonotonicClock,
  private val scheduler: TimerScheduler,
  private val callbacks: BackgroundSuspendCallbacks,
  private val configChangeFallbackMs: Long = DEFAULT_CONFIG_CHANGE_FALLBACK_MS
) {
  private val startedActivityIds = LinkedHashSet<Int>()
  private var hasObservedActivityCallback: Boolean = false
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
  private var configChangeFallbackGeneration: Long = 0L
  private var configChangeFallbackTimer: CancellableTimer? = null

  val isInBackground: Boolean
    get() = synchronized(lock) { inBackground }

  val isNativeSuspended: Boolean
    get() = synchronized(lock) { nativeSuspended }

  val startedActivityCount: Int
    get() = synchronized(lock) { startedActivityIds.size }

  val currentWorkletGeneration: Long
    get() = synchronized(lock) { activeWorkletGeneration }

  fun currentGraceMs(): Long = synchronized(lock) { graceMs }

  /**
   * Must be invoked under [lock]. Returns the latest monotonic lifecycle sequence allocated so far.
   */
  fun currentLifecycleSeqLocked(): Long = lifecycleSeq

  fun seedStartedActivity(activityId: Int) {
    seedInitialVisibility(startedActivityId = activityId, initiallyForeground = true)
  }

  /**
   * Atomically registers the platform visibility observer and seeds initial visibility under [lock].
   * Intended to run on the Android main thread so no activity lifecycle callback can interleave
   * between observer registration and visibility sampling.
   */
  fun attachVisibilityObserver(registerAndSample: () -> InitialVisibility) {
    synchronized(lock) {
      val initial = registerAndSample()
      seedInitialVisibilityLocked(initial.startedActivityId, initial.initiallyForeground)
    }
  }

  /**
   * Seeds initial process/activity visibility on cold attach unless live ActivityLifecycleCallbacks
   * have already been observed.
   */
  fun seedInitialVisibility(startedActivityId: Int?, initiallyForeground: Boolean) {
    synchronized(lock) {
      seedInitialVisibilityLocked(startedActivityId, initiallyForeground)
    }
  }

  private fun seedInitialVisibilityLocked(startedActivityId: Int?, initiallyForeground: Boolean) {
    if (hasObservedActivityCallback) {
      return
    }
    if (startedActivityId != null) {
      startedActivityIds.add(startedActivityId)
      configChangeInProgress = false
      cancelConfigChangeFallbackLocked()
      inBackground = false
      backgroundEnteredAtMs = null
    } else if (!initiallyForeground) {
      startedActivityIds.clear()
      configChangeInProgress = false
      cancelConfigChangeFallbackLocked()
      if (!inBackground) {
        inBackground = true
        backgroundEnteredAtMs = clock.nowMs()
      }
      reconcileBackgroundDeadlineLocked()
    } else {
      configChangeInProgress = false
      cancelConfigChangeFallbackLocked()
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
    synchronized(lock) {
      graceMs = validated
      if (inBackground && activeWorkletGeneration != 0L && !nativeSuspended && !jsSuspended) {
        reconcileBackgroundDeadlineLocked()
      }
    }
  }

  fun onActivityStarted(activityId: Int) {
    synchronized(lock) {
      hasObservedActivityCallback = true
      startedActivityIds.add(activityId)
      configChangeInProgress = false
      cancelConfigChangeFallbackLocked()
      if (!inBackground) {
        return
      }
      inBackground = false
      backgroundEnteredAtMs = null
      cancelTimerLocked()
      if (nativeSuspended) {
        nativeSuspended = false
        val gen = activeWorkletGeneration
        if (gen != 0L && !jsSuspended) {
          val seq = ++lifecycleSeq
          callbacks.sendResume(gen, seq)
        }
      }
    }
  }

  fun onActivityStopped(activityId: Int, isChangingConfigurations: Boolean) {
    synchronized(lock) {
      hasObservedActivityCallback = true
      startedActivityIds.remove(activityId)
      if (startedActivityIds.isNotEmpty()) {
        return
      }
      if (isChangingConfigurations) {
        configChangeInProgress = true
        scheduleConfigChangeFallbackLocked()
        return
      }
      configChangeInProgress = false
      cancelConfigChangeFallbackLocked()
      enterBackgroundLocked()
    }
  }

  /**
   * Reconciles a process-level `ON_STOP` callback from `ProcessLifecycleOwner`.
   *
   * When cold attach fell back to `ProcessLifecycleOwner` while `currentActivity == null` inside
   * its 700ms stop debounce window, this ensures the delayed `ON_STOP` transitions to background
   * once no started activities exist and no configuration change is in progress. Ignored when
   * real activities are started or when already backgrounded.
   */
  fun onProcessBackgrounded() {
    synchronized(lock) {
      if (startedActivityIds.isNotEmpty() || configChangeInProgress || inBackground) {
        return
      }
      hasObservedActivityCallback = true
      enterBackgroundLocked()
    }
  }

  /**
   * Must be invoked under [lock] when a new worklet instance starts. Returns the new monotonic
   * worklet generation.
   */
  fun onWorkletStartedLocked(): Long {
    val newGen = ++lastWorkletGeneration
    activeWorkletGeneration = newGen
    nativeSuspended = false
    jsSuspended = false
    cancelTimerLocked()
    if (inBackground) {
      reconcileBackgroundDeadlineLocked()
    }
    return newGen
  }

  /**
   * Must be invoked under [lock]. Returns whether the active worklet is currently suspended
   * (natively or via explicit JS suspend), so `startTunnel` can report `deferred = true`
   * synchronously before waiting for the async worklet acknowledgement.
   */
  fun isSuspendedLocked(): Boolean = nativeSuspended || jsSuspended

  /**
   * Must be invoked under [lock] immediately before enqueuing `OP_START_TUNNEL` so an overdue
   * background deadline synchronously enqueues `OP_SUSPEND` before `OP_START_TUNNEL`.
   */
  fun enforceBackgroundDeadlineBeforeStartLocked() {
    val targetWorkletGen = activeWorkletGeneration
    if (!inBackground || targetWorkletGen == 0L || nativeSuspended || jsSuspended) {
      return
    }
    val enteredAt = backgroundEnteredAtMs ?: clock.nowMs().also { backgroundEnteredAtMs = it }
    val elapsedMs = (clock.nowMs() - enteredAt).coerceAtLeast(0L)
    if (graceMs - elapsedMs <= 0L) {
      cancelTimerLocked()
      suspendForBackgroundLocked(targetWorkletGen)
    }
  }

  /**
   * Invoked under [lock] when the active worklet stops/crashes. Preserves [inBackground] and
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
    synchronized(lock) {
      cancelTimerLocked()
      nativeSuspended = false
      val gen = activeWorkletGeneration
      if (gen == 0L) {
        return
      }
      jsSuspended = true
      val seq = ++lifecycleSeq
      callbacks.sendSuspend(gen, seq)
    }
  }

  fun onJsResume() {
    synchronized(lock) {
      cancelTimerLocked()
      nativeSuspended = false
      jsSuspended = false
      val gen = activeWorkletGeneration
      if (gen == 0L) {
        return
      }
      val seq = ++lifecycleSeq
      callbacks.sendResume(gen, seq)
    }
  }

  fun destroy() {
    synchronized(lock) {
      cancelTimerLocked()
      cancelConfigChangeFallbackLocked()
      startedActivityIds.clear()
      hasObservedActivityCallback = false
      configChangeInProgress = false
      inBackground = false
      backgroundEnteredAtMs = null
      activeWorkletGeneration = 0L
      nativeSuspended = false
      jsSuspended = false
    }
  }

  private fun enterBackgroundLocked() {
    if (inBackground) {
      return
    }
    inBackground = true
    backgroundEnteredAtMs = clock.nowMs()
    reconcileBackgroundDeadlineLocked()
  }

  private fun scheduleConfigChangeFallbackLocked() {
    cancelConfigChangeFallbackLocked()
    val expectedFallbackGen = configChangeFallbackGeneration
    configChangeFallbackTimer = scheduler.schedule(configChangeFallbackMs) {
      onConfigChangeFallbackFired(expectedFallbackGen)
    }
  }

  private fun cancelConfigChangeFallbackLocked() {
    configChangeFallbackGeneration += 1L
    configChangeFallbackTimer?.cancel()
    configChangeFallbackTimer = null
  }

  private fun onConfigChangeFallbackFired(expectedFallbackGen: Long) {
    synchronized(lock) {
      if (
        configChangeFallbackGeneration != expectedFallbackGen ||
        !configChangeInProgress ||
        startedActivityIds.isNotEmpty() ||
        inBackground
      ) {
        return
      }
      configChangeFallbackTimer = null
      configChangeInProgress = false
      enterBackgroundLocked()
    }
  }

  private fun reconcileBackgroundDeadlineLocked() {
    val targetWorkletGen = activeWorkletGeneration
    if (!inBackground || targetWorkletGen == 0L || nativeSuspended || jsSuspended) {
      return
    }
    val enteredAt = backgroundEnteredAtMs ?: clock.nowMs().also { backgroundEnteredAtMs = it }
    val elapsedMs = (clock.nowMs() - enteredAt).coerceAtLeast(0L)
    val remainingMs = graceMs - elapsedMs
    cancelTimerLocked()
    if (remainingMs <= 0L) {
      suspendForBackgroundLocked(targetWorkletGen)
      return
    }
    val expectedTimerGen = timerGeneration
    pendingTimer = scheduler.schedule(remainingMs) {
      onBackgroundTimerFired(targetWorkletGen, expectedTimerGen)
    }
  }

  private fun onBackgroundTimerFired(targetWorkletGen: Long, expectedTimerGen: Long) {
    synchronized(lock) {
      if (
        timerGeneration != expectedTimerGen ||
        !inBackground ||
        activeWorkletGeneration != targetWorkletGen ||
        targetWorkletGen == 0L ||
        nativeSuspended ||
        jsSuspended
      ) {
        return
      }
      pendingTimer = null
      suspendForBackgroundLocked(targetWorkletGen)
    }
  }

  private fun suspendForBackgroundLocked(targetWorkletGen: Long) {
    val seq = ++lifecycleSeq
    val sent = callbacks.sendSuspend(targetWorkletGen, seq)
    if (!sent || activeWorkletGeneration != targetWorkletGen) {
      return
    }
    nativeSuspended = true
  }

  private fun cancelTimerLocked() {
    timerGeneration += 1L
    pendingTimer?.cancel()
    pendingTimer = null
  }

  companion object {
    const val DEFAULT_BACKGROUND_SUSPEND_GRACE_MS = 15_000L
    const val MAX_BACKGROUND_SUSPEND_GRACE_MS = 86_400_000L
    const val DEFAULT_CONFIG_CHANGE_FALLBACK_MS = 2_000L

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

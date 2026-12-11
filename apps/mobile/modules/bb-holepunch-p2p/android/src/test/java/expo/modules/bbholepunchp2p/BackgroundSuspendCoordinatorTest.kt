package expo.modules.bbholepunchp2p

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class BackgroundSuspendCoordinatorTest {
  private class FakeClock(var now: Long = 1_000L) : MonotonicClock {
    override fun nowMs(): Long = now
    fun advanceBy(deltaMs: Long) {
      now += deltaMs
    }
  }

  private class FakeTimerEntry(
    val fireAtMs: Long,
    val delayMs: Long,
    val task: () -> Unit
  ) : CancellableTimer {
    var cancelled: Boolean = false
    var fired: Boolean = false
    override fun cancel() {
      cancelled = true
    }
  }

  private class FakeScheduler(private val clock: FakeClock) : TimerScheduler {
    val entries = mutableListOf<FakeTimerEntry>()

    override fun schedule(delayMs: Long, task: () -> Unit): CancellableTimer {
      val entry = FakeTimerEntry(clock.now + delayMs, delayMs, task)
      entries.add(entry)
      return entry
    }

    fun activeEntries(): List<FakeTimerEntry> = entries.filter { !it.cancelled && !it.fired }

    fun advanceTimeAndRunDue(deltaMs: Long) {
      clock.advanceBy(deltaMs)
      while (true) {
        val next = entries
          .filter { !it.cancelled && !it.fired && it.fireAtMs <= clock.now }
          .minByOrNull { it.fireAtMs } ?: break
        next.fired = true
        next.task()
      }
    }
  }

  private data class LifecycleCommand(val workletGeneration: Long, val lifecycleSeq: Long)

  private class RecordingCallbacks : BackgroundSuspendCallbacks {
    val suspendCalls = mutableListOf<LifecycleCommand>()
    val resumeCalls = mutableListOf<LifecycleCommand>()
    var suspendResult: Boolean = true
    var resumeResult: Boolean = true

    override fun sendSuspend(workletGeneration: Long, lifecycleSeq: Long): Boolean {
      suspendCalls.add(LifecycleCommand(workletGeneration, lifecycleSeq))
      return suspendResult
    }

    override fun sendResume(workletGeneration: Long, lifecycleSeq: Long): Boolean {
      resumeCalls.add(LifecycleCommand(workletGeneration, lifecycleSeq))
      return resumeResult
    }
  }

  private class Harness(configChangeFallbackMs: Long = BackgroundSuspendCoordinator.DEFAULT_CONFIG_CHANGE_FALLBACK_MS) {
    val lock = Any()
    val clock = FakeClock(1_000L)
    val scheduler = FakeScheduler(clock)
    val callbacks = RecordingCallbacks()
    val coordinator = BackgroundSuspendCoordinator(
      lock = lock,
      clock = clock,
      scheduler = scheduler,
      callbacks = callbacks,
      configChangeFallbackMs = configChangeFallbackMs
    )

    fun startWorklet(): Long = synchronized(lock) {
      coordinator.onWorkletStartedLocked()
    }

    fun stopWorklet(gen: Long): Long? = synchronized(lock) {
      coordinator.onWorkletStoppedLocked(gen)
    }

    fun enforceDeadlineBeforeStart() = synchronized(lock) {
      coordinator.enforceBackgroundDeadlineBeforeStartLocked()
    }
  }

  @Test
  fun backgroundBeforeWorkletExistsArmsRemainingDeadlineAndSuspendsImmediatelyIfExpired() {
    val h = Harness()
    h.coordinator.seedStartedActivity(101)

    h.coordinator.onActivityStopped(101, isChangingConfigurations = false)
    assertTrue(h.coordinator.isInBackground)
    assertEquals(0, h.scheduler.activeEntries().size)
    assertEquals(0, h.callbacks.suspendCalls.size)

    // Worklet starts 6s into the 15s background window -> must arm for remaining 9s.
    h.clock.advanceBy(6_000L)
    val gen1 = h.startWorklet()
    assertEquals(1L, gen1)
    assertEquals(1, h.scheduler.activeEntries().size)
    assertEquals(9_000L, h.scheduler.activeEntries().single().delayMs)
    assertFalse(h.coordinator.isNativeSuspended)

    h.scheduler.advanceTimeAndRunDue(8_999L)
    assertEquals(0, h.callbacks.suspendCalls.size)

    h.scheduler.advanceTimeAndRunDue(1L)
    assertEquals(listOf(LifecycleCommand(1L, 1L)), h.callbacks.suspendCalls)
    assertTrue(h.coordinator.isNativeSuspended)

    // Worklet crashes and restarts while still backgrounded past deadline -> suspends immediately.
    val stopSeq = h.stopWorklet(gen1)
    assertEquals(2L, stopSeq)
    h.clock.advanceBy(5_000L)
    val gen2 = h.startWorklet()
    assertEquals(2L, gen2)
    assertEquals(
      listOf(LifecycleCommand(1L, 1L), LifecycleCommand(2L, 3L)),
      h.callbacks.suspendCalls
    )
    assertTrue(h.coordinator.isNativeSuspended)
    assertEquals(0, h.scheduler.activeEntries().size)
  }

  @Test
  fun coldAttachWhileAlreadyBackgroundedArmsDeadlineAndEnforcesExpiryOnStart() {
    val h = Harness()
    h.coordinator.seedInitialVisibility(startedActivityId = null, initiallyForeground = false)
    assertTrue(h.coordinator.isInBackground)
    assertEquals(0, h.scheduler.activeEntries().size)

    // First worklet attaches 5s after cold-attach background seed -> arms for remaining 10s.
    h.clock.advanceBy(5_000L)
    val gen = h.startWorklet()
    assertEquals(1L, gen)
    assertEquals(1, h.scheduler.activeEntries().size)
    assertEquals(10_000L, h.scheduler.activeEntries().single().delayMs)

    // Simulate overdue deadline before timer coroutine runs when startTunnel arrives.
    h.clock.advanceBy(10_000L)
    h.enforceDeadlineBeforeStart()
    assertTrue(h.coordinator.isNativeSuspended)
    assertEquals(listOf(LifecycleCommand(1L, 1L)), h.callbacks.suspendCalls)
    assertEquals(0, h.scheduler.activeEntries().size)

    // Foreground return later resumes the suspended worklet with monotonic seq 2.
    h.coordinator.onActivityStarted(101)
    assertFalse(h.coordinator.isInBackground)
    assertFalse(h.coordinator.isNativeSuspended)
    assertEquals(listOf(LifecycleCommand(1L, 2L)), h.callbacks.resumeCalls)
  }

  @Test
  fun overdueDeadlineRaceBeforeStartTunnelSynchronouslySuspendsBeforeStart() {
    val h = Harness()
    h.coordinator.seedStartedActivity(101)
    h.startWorklet()

    h.coordinator.onActivityStopped(101, isChangingConfigurations = false)
    val pendingTimer = h.scheduler.activeEntries().single()

    // Advance monotonic clock past deadline WITHOUT firing the coroutine timer yet.
    h.clock.advanceBy(15_500L)
    assertFalse(h.coordinator.isNativeSuspended)

    // startTunnel checks deadline under lock -> must suspend synchronously before OP_START_TUNNEL.
    h.enforceDeadlineBeforeStart()
    assertTrue(h.coordinator.isNativeSuspended)
    assertTrue(pendingTimer.cancelled)
    assertEquals(listOf(LifecycleCommand(1L, 1L)), h.callbacks.suspendCalls)

    // Late timer firing after synchronous suspend must not send a duplicate OP_SUSPEND.
    pendingTimer.task()
    assertEquals(listOf(LifecycleCommand(1L, 1L)), h.callbacks.suspendCalls)
  }

  @Test
  fun workletStartedAfterBackgroundDeadlineAlreadyElapsedSuspendsImmediately() {
    val h = Harness()
    h.coordinator.seedStartedActivity(101)
    h.coordinator.onActivityStopped(101, isChangingConfigurations = false)

    h.clock.advanceBy(20_000L)
    val gen = h.startWorklet()
    assertEquals(1L, gen)
    assertEquals(listOf(LifecycleCommand(1L, 1L)), h.callbacks.suspendCalls)
    assertTrue(h.coordinator.isNativeSuspended)
    assertEquals(0, h.scheduler.activeEntries().size)
  }

  @Test
  fun foregroundReturnCancelsPendingTimerBeforeExpiryAndResumesOnlyWhenNativeSuspended() {
    val h = Harness()
    h.coordinator.seedStartedActivity(101)
    h.startWorklet()

    h.coordinator.onActivityStopped(101, isChangingConfigurations = false)
    assertEquals(1, h.scheduler.activeEntries().size)
    val firstTimer = h.scheduler.activeEntries().single()

    h.scheduler.advanceTimeAndRunDue(10_000L)
    h.coordinator.onActivityStarted(101)
    assertTrue(firstTimer.cancelled)
    assertFalse(h.coordinator.isInBackground)
    assertFalse(h.coordinator.isNativeSuspended)
    assertEquals(0, h.callbacks.suspendCalls.size)
    assertEquals(0, h.callbacks.resumeCalls.size)

    // Stale timer callback firing after foreground return must be ignored.
    firstTimer.task()
    assertEquals(0, h.callbacks.suspendCalls.size)
    assertFalse(h.coordinator.isNativeSuspended)

    // Second background session runs to full expiry and resumes on foreground return.
    h.coordinator.onActivityStopped(101, isChangingConfigurations = false)
    h.scheduler.advanceTimeAndRunDue(15_000L)
    assertEquals(listOf(LifecycleCommand(1L, 1L)), h.callbacks.suspendCalls)
    assertTrue(h.coordinator.isNativeSuspended)

    h.coordinator.onActivityStarted(101)
    assertFalse(h.coordinator.isNativeSuspended)
    assertEquals(listOf(LifecycleCommand(1L, 2L)), h.callbacks.resumeCalls)
  }

  @Test
  fun activityConfigurationChangeStaysForegroundWhenReplacedAndFallsBackToBackgroundIfNotReplaced() {
    val h = Harness(configChangeFallbackMs = 2_000L)
    h.coordinator.seedStartedActivity(101)
    h.startWorklet()

    // Case 1: replacement activity arrives within fallback window -> stays foreground.
    h.coordinator.onActivityStopped(101, isChangingConfigurations = true)
    assertFalse(h.coordinator.isInBackground)
    assertEquals(1, h.scheduler.activeEntries().size)
    assertEquals(2_000L, h.scheduler.activeEntries().single().delayMs)
    val fallbackTimer = h.scheduler.activeEntries().single()

    h.scheduler.advanceTimeAndRunDue(500L)
    h.coordinator.onActivityStarted(102)
    assertTrue(fallbackTimer.cancelled)
    assertFalse(h.coordinator.isInBackground)
    assertEquals(1, h.coordinator.startedActivityCount)

    h.scheduler.advanceTimeAndRunDue(30_000L)
    assertEquals(0, h.callbacks.suspendCalls.size)

    // Case 2: no replacement activity ever arrives -> fallback transitions to background.
    h.coordinator.onActivityStopped(102, isChangingConfigurations = true)
    assertFalse(h.coordinator.isInBackground)

    h.scheduler.advanceTimeAndRunDue(1_999L)
    assertFalse(h.coordinator.isInBackground)

    h.scheduler.advanceTimeAndRunDue(1L)
    assertTrue(h.coordinator.isInBackground)
    assertEquals(1, h.scheduler.activeEntries().size)
    assertEquals(15_000L, h.scheduler.activeEntries().single().delayMs)

    h.scheduler.advanceTimeAndRunDue(15_000L)
    assertTrue(h.coordinator.isNativeSuspended)
    assertEquals(listOf(LifecycleCommand(1L, 1L)), h.callbacks.suspendCalls)
  }

  @Test
  fun multiActivityStartStopRefcountingKeepsForegroundUntilLastActivityStops() {
    val h = Harness()
    h.coordinator.seedStartedActivity(101)
    h.coordinator.onActivityStarted(101)
    assertEquals(1, h.coordinator.startedActivityCount)
    h.startWorklet()

    h.coordinator.onActivityStarted(202)
    assertEquals(2, h.coordinator.startedActivityCount)
    h.coordinator.onActivityStopped(101, isChangingConfigurations = false)
    assertEquals(1, h.coordinator.startedActivityCount)
    assertFalse(h.coordinator.isInBackground)
    assertEquals(0, h.scheduler.activeEntries().size)

    h.coordinator.onActivityStopped(202, isChangingConfigurations = false)
    assertEquals(0, h.coordinator.startedActivityCount)
    assertTrue(h.coordinator.isInBackground)
    assertEquals(1, h.scheduler.activeEntries().size)
  }

  @Test
  fun staleGenerationTimerCallbackAfterWorkletRestartIsIgnored() {
    val h = Harness()
    h.coordinator.seedStartedActivity(101)
    val gen1 = h.startWorklet()

    h.coordinator.onActivityStopped(101, isChangingConfigurations = false)
    val staleTimer = h.scheduler.activeEntries().single()

    h.clock.advanceBy(5_000L)
    h.stopWorklet(gen1)
    val gen2 = h.startWorklet()
    assertEquals(2L, gen2)
    assertTrue(staleTimer.cancelled)
    assertEquals(1, h.scheduler.activeEntries().size)
    assertEquals(10_000L, h.scheduler.activeEntries().single().delayMs)

    staleTimer.task()
    assertEquals(0, h.callbacks.suspendCalls.size)

    h.scheduler.advanceTimeAndRunDue(10_000L)
    assertEquals(listOf(LifecycleCommand(2L, 2L)), h.callbacks.suspendCalls)
  }

  @Test
  fun setBackgroundSuspendGraceMsValidatesAndPreservesOriginalBackgroundEnteredAt() {
    val h = Harness()
    for (invalid in listOf(-1.0, 1.5, Double.NaN, Double.POSITIVE_INFINITY, Double.NEGATIVE_INFINITY, 86_400_001.0)) {
      try {
        h.coordinator.setBackgroundSuspendGraceMs(invalid)
        fail("Expected IllegalArgumentException for graceMs=$invalid")
      } catch (_: IllegalArgumentException) {
        // expected
      }
    }

    h.coordinator.setBackgroundSuspendGraceMs(86_400_000.0)
    assertEquals(86_400_000L, h.coordinator.currentGraceMs())

    h.coordinator.setBackgroundSuspendGraceMs(15_000.0)
    h.coordinator.seedStartedActivity(101)
    h.startWorklet()

    h.coordinator.onActivityStopped(101, isChangingConfigurations = false)
    h.clock.advanceBy(6_000L)

    h.coordinator.setBackgroundSuspendGraceMs(10_000.0)
    assertEquals(1, h.scheduler.activeEntries().size)
    assertEquals(4_000L, h.scheduler.activeEntries().single().delayMs)

    h.coordinator.setBackgroundSuspendGraceMs(5_000.0)
    assertEquals(0, h.scheduler.activeEntries().size)
    assertEquals(listOf(LifecycleCommand(1L, 1L)), h.callbacks.suspendCalls)
    assertTrue(h.coordinator.isNativeSuspended)

    h.coordinator.onActivityStarted(101)
    assertEquals(listOf(LifecycleCommand(1L, 2L)), h.callbacks.resumeCalls)
    h.coordinator.setBackgroundSuspendGraceMs(0.0)
    h.coordinator.onActivityStopped(101, isChangingConfigurations = false)
    assertEquals(
      listOf(LifecycleCommand(1L, 1L), LifecycleCommand(1L, 3L)),
      h.callbacks.suspendCalls
    )
    assertEquals(0, h.scheduler.activeEntries().size)
    assertTrue(h.coordinator.isNativeSuspended)
  }
}

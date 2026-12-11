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

  private class RecordingCallbacks : BackgroundSuspendCallbacks {
    val suspendCalls = mutableListOf<Long>()
    val resumeCalls = mutableListOf<Long>()
    val emittedEvents = mutableListOf<LifecycleEvent>()
    var suspendResult: Boolean = true
    var resumeResult: Boolean = true

    override fun sendSuspend(workletGeneration: Long): Boolean {
      suspendCalls.add(workletGeneration)
      return suspendResult
    }

    override fun sendResume(workletGeneration: Long): Boolean {
      resumeCalls.add(workletGeneration)
      return resumeResult
    }

    override fun emitLifecycleEvent(event: LifecycleEvent) {
      emittedEvents.add(event)
    }
  }

  private class Harness {
    val lock = Any()
    val clock = FakeClock(1_000L)
    val scheduler = FakeScheduler(clock)
    val callbacks = RecordingCallbacks()
    val coordinator = BackgroundSuspendCoordinator(
      lock = lock,
      clock = clock,
      scheduler = scheduler,
      callbacks = callbacks
    )

    fun startWorklet(): Long {
      val (gen, event) = synchronized(lock) {
        coordinator.onWorkletStartedLocked()
      }
      if (event != null) {
        callbacks.emitLifecycleEvent(event)
      }
      return gen
    }

    fun stopWorklet(gen: Long): Long? = synchronized(lock) {
      coordinator.onWorkletStoppedLocked(gen)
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
    assertEquals(listOf(1L), h.callbacks.suspendCalls)
    assertTrue(h.coordinator.isNativeSuspended)
    assertEquals(
      listOf(LifecycleEvent("suspended", 1L, 1L)),
      h.callbacks.emittedEvents
    )

    // Worklet crashes and restarts while still backgrounded past deadline -> suspends immediately.
    val stopSeq = h.stopWorklet(gen1)
    assertEquals(2L, stopSeq)
    h.clock.advanceBy(5_000L)
    val gen2 = h.startWorklet()
    assertEquals(2L, gen2)
    assertEquals(listOf(1L, 2L), h.callbacks.suspendCalls)
    assertTrue(h.coordinator.isNativeSuspended)
    assertEquals(0, h.scheduler.activeEntries().size)
    assertEquals(
      LifecycleEvent("suspended", 3L, 2L),
      h.callbacks.emittedEvents.last()
    )
  }

  @Test
  fun workletStartedAfterBackgroundDeadlineAlreadyElapsedSuspendsImmediately() {
    val h = Harness()
    h.coordinator.seedStartedActivity(101)
    h.coordinator.onActivityStopped(101, isChangingConfigurations = false)

    h.clock.advanceBy(20_000L)
    val gen = h.startWorklet()
    assertEquals(1L, gen)
    assertEquals(listOf(1L), h.callbacks.suspendCalls)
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

    // Even if a stale timer callback somehow fires after foreground return, it must be ignored.
    firstTimer.task()
    assertEquals(0, h.callbacks.suspendCalls.size)
    assertFalse(h.coordinator.isNativeSuspended)

    // Second background session runs to full expiry and resumes on foreground return.
    h.coordinator.onActivityStopped(101, isChangingConfigurations = false)
    h.scheduler.advanceTimeAndRunDue(15_000L)
    assertEquals(listOf(1L), h.callbacks.suspendCalls)
    assertTrue(h.coordinator.isNativeSuspended)

    h.coordinator.onActivityStarted(101)
    assertFalse(h.coordinator.isNativeSuspended)
    assertEquals(listOf(1L), h.callbacks.resumeCalls)
    assertEquals(
      listOf(
        LifecycleEvent("suspended", 1L, 1L),
        LifecycleEvent("reconnecting", 2L, 1L)
      ),
      h.callbacks.emittedEvents
    )
  }

  @Test
  fun activityConfigurationChangeDoesNotTriggerBackgroundSuspend() {
    val h = Harness()
    h.coordinator.seedStartedActivity(101)
    h.startWorklet()

    h.coordinator.onActivityStopped(101, isChangingConfigurations = true)
    assertFalse(h.coordinator.isInBackground)
    assertEquals(0, h.scheduler.activeEntries().size)

    h.scheduler.advanceTimeAndRunDue(30_000L)
    assertEquals(0, h.callbacks.suspendCalls.size)

    h.coordinator.onActivityStarted(102)
    assertFalse(h.coordinator.isInBackground)
    assertEquals(1, h.coordinator.startedActivityCount)

    // Real background after recreated activity stops normally.
    h.coordinator.onActivityStopped(102, isChangingConfigurations = false)
    assertTrue(h.coordinator.isInBackground)
    assertEquals(1, h.scheduler.activeEntries().size)
  }

  @Test
  fun multiActivityStartStopRefcountingKeepsForegroundUntilLastActivityStops() {
    val h = Harness()
    h.coordinator.seedStartedActivity(101)
    // Duplicate start of already-seeded activity must be idempotent.
    h.coordinator.onActivityStarted(101)
    assertEquals(1, h.coordinator.startedActivityCount)
    h.startWorklet()

    // Second activity starts -> count 2; first stops -> count 1 (still foreground).
    h.coordinator.onActivityStarted(202)
    assertEquals(2, h.coordinator.startedActivityCount)
    h.coordinator.onActivityStopped(101, isChangingConfigurations = false)
    assertEquals(1, h.coordinator.startedActivityCount)
    assertFalse(h.coordinator.isInBackground)
    assertEquals(0, h.scheduler.activeEntries().size)

    // Second activity stops -> count 0 -> enters background.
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

    // Invoking the stale timer callback manually must not suspend gen2 early.
    staleTimer.task()
    assertEquals(0, h.callbacks.suspendCalls.size)

    h.scheduler.advanceTimeAndRunDue(10_000L)
    assertEquals(listOf(2L), h.callbacks.suspendCalls)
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

    // Updating grace to 10s when 6s already elapsed must schedule only remaining 4s (not 10s).
    h.coordinator.setBackgroundSuspendGraceMs(10_000.0)
    assertEquals(1, h.scheduler.activeEntries().size)
    assertEquals(4_000L, h.scheduler.activeEntries().single().delayMs)

    // Updating grace to 5s when 6s already elapsed must suspend immediately.
    h.coordinator.setBackgroundSuspendGraceMs(5_000.0)
    assertEquals(0, h.scheduler.activeEntries().size)
    assertEquals(listOf(1L), h.callbacks.suspendCalls)
    assertTrue(h.coordinator.isNativeSuspended)

    // Returning foreground and configuring 0ms suspends immediately on next background entry.
    h.coordinator.onActivityStarted(101)
    assertEquals(listOf(1L), h.callbacks.resumeCalls)
    h.coordinator.setBackgroundSuspendGraceMs(0.0)
    h.coordinator.onActivityStopped(101, isChangingConfigurations = false)
    assertEquals(listOf(1L, 1L), h.callbacks.suspendCalls)
    assertEquals(0, h.scheduler.activeEntries().size)
    assertTrue(h.coordinator.isNativeSuspended)
  }
}

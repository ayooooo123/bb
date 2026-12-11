package to.holepunch.bare.kit

import kotlinx.coroutines.CompletableDeferred

/**
 * A Bare runtime running on a thread of its own within the process, created with the `Worklet()`
 * function of the platform.
 *
 * Closing a worklet terminates it, so keep it open for as long as it should run. Use [Ipc] to
 * communicate with it. Once closed, [terminate] does nothing and the other methods throw
 * [IllegalStateException].
 */
public class Worklet internal constructor(internal val handle: Long) : AutoCloseable {
  /** The options of a worklet. */
  public data class Options(
    /**
     * The memory limit of each JavaScript heap in bytes, or 0 to infer the limit from the amount of
     * physical memory of the device.
     */
    public val memoryLimit: Long = 0
  )

  // The native worklet is freed once closed, so every call into it holds the lock.
  private val lock = Any()
  private var closed = false
  private val exited = CompletableDeferred<Int>()

  public fun start(
    filename: String,
    source: ByteArray? = null,
    arguments: List<String> = emptyList(),
  ) {
    withHandle { Native.workletStart(it, this, filename, source, arguments.toTypedArray()) }
  }

  public fun suspend(linger: Int = -1): Unit = withHandle { Native.workletSuspend(it, linger) }

  public fun resume(): Unit = withHandle { Native.workletResume(it) }

  public fun wakeup(deadline: Int = -1): Unit = withHandle { Native.workletWakeup(it, deadline) }

  public fun terminate(): Unit = synchronized(lock) { if (!closed) Native.workletTerminate(handle) }

  public suspend fun wait(): Int = exited.await()

  public override fun close(): Unit =
    synchronized(lock) {
      if (closed) return

      closed = true

      Native.workletDestroy(handle)
    }

  internal fun <T> withHandle(block: (Long) -> T): T =
    synchronized(lock) {
      check(!closed) { "The worklet is closed" }

      block(handle)
    }

  @Suppress("unused")
  private fun onExit(code: Int) {
    exited.complete(code)
  }

  public companion object {
    public fun optimizeForMemory(enabled: Boolean): Unit = Native.optimizeForMemory(enabled)

    public fun teardown(): Unit = Native.teardown()
  }
}

public fun Worklet(context: android.content.Context, options: Worklet.Options = Worklet.Options()): Worklet =
  Worklet(Native.workletCreate(options.memoryLimit, context.applicationContext))

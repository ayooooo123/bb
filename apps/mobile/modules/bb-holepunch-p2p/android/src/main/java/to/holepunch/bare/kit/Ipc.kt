package to.holepunch.bare.kit

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow

/**
 * The host end of the IPC of a worklet, exposed as `Bare.IPC` in the worklet.
 */
public class Ipc(worklet: Worklet) : AutoCloseable {
  private val handle = worklet.withHandle(Native::ipcCreate)

  private val lock = Any()
  private val buffer = ByteArray(READ_BUFFER_SIZE)
  private val writes = ArrayDeque<Write>()
  private var collected = false
  private var pending: CompletableDeferred<ByteArray?>? = null
  private var ending = false
  private var closed = false

  private val poll =
    try {
      Native.pollCreate(handle, this)
    } catch (error: BareKitException) {
      Native.ipcDestroy(handle)

      throw error
    }

  init {
    synchronized(lock) { update() }
  }

  public val data: Flow<ByteArray> = flow {
    synchronized(lock) {
      check(!collected) { "The data of the IPC can be collected just once" }

      collected = true
    }

    while (true) emit(read() ?: break)
  }

  public suspend fun write(data: ByteArray) {
    val written = CompletableDeferred<Unit>()

    synchronized(lock) {
      if (closed || ending) throw BareKitException.Closed()

      writes.addLast(Write(data, written))

      flush()
      update()
    }

    written.await()
  }

  public fun end() {
    synchronized(lock) {
      if (closed || ending) return

      ending = true

      if (writes.isEmpty()) Native.ipcEnd(handle)
    }
  }

  public override fun close() {
    synchronized(lock) {
      if (closed) return

      closed = true

      fail(BareKitException.Closed())

      pending?.complete(null)
      pending = null
    }

    // Outside of the lock, as destroying the poll waits for a running callback, which takes it.
    Native.pollDestroy(poll)
    Native.ipcDestroy(handle)
  }

  @Suppress("unused")
  private fun onPoll(events: Int) {
    synchronized(lock) {
      if (closed) return

      if (events and READABLE != 0) receive()
      if (events and WRITABLE != 0) flush()

      update()
    }
  }

  private fun update() {
    var events = 0

    if (pending != null) events = events or READABLE
    if (writes.isNotEmpty()) events = events or WRITABLE

    if (events == 0) Native.pollStop(poll) else Native.pollStart(poll, events)
  }

  private suspend fun read(): ByteArray? {
    val received = CompletableDeferred<ByteArray?>()

    synchronized(lock) {
      if (closed) return null

      pending = received

      receive()
      update()
    }

    try {
      return received.await()
    } finally {
      synchronized(lock) {
        if (pending === received) {
          pending = null

          update()
        }
      }
    }
  }

  private fun receive() {
    val received = pending ?: return

    val read = Native.ipcRead(handle, buffer)

    if (read == WOULD_BLOCK) return

    pending = null

    received.complete(if (read > 0) buffer.copyOf(read) else null)
  }

  private fun flush() {
    while (true) {
      val write = writes.firstOrNull() ?: return drained()

      val remaining = write.data.size - write.offset

      val written =
        if (remaining == 0) 0 else Native.ipcWrite(handle, write.data, write.offset, remaining)

      when {
        written == ERROR -> return fail(BareKitException.PeerClosed())
        written == WOULD_BLOCK -> return
        written < remaining -> write.offset += written
        else -> {
          writes.removeFirst()

          write.written.complete(Unit)
        }
      }
    }
  }

  private fun drained() {
    if (ending) Native.ipcEnd(handle)
  }

  private fun fail(error: Exception) {
    for (write in writes) write.written.completeExceptionally(error)

    writes.clear()
  }

  private class Write(val data: ByteArray, val written: CompletableDeferred<Unit>) {
    var offset = 0
  }

  private companion object {
    const val READ_BUFFER_SIZE = 64 * 1024

    const val READABLE = 0x1
    const val WRITABLE = 0x2

    const val WOULD_BLOCK = -1
    const val ERROR = -2
  }
}

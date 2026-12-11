function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function readFiniteNonNegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

function isStreamClosedOrDestroyed(stream: Record<string, unknown>): boolean {
  return stream.destroyed === true || stream._closed === true;
}

function readSingleStreamQueueBytes(stream: unknown): number {
  if (!isRecord(stream) || isStreamClosedOrDestroyed(stream)) {
    return 0;
  }
  const writableState = stream._writableState;
  if (isRecord(writableState) && typeof writableState.buffered === "number") {
    return readFiniteNonNegative(writableState.buffered);
  }
  return readFiniteNonNegative(stream.writableLength);
}

function readUdxUnackedBytes(stream: unknown): number {
  if (!isRecord(stream) || isStreamClosedOrDestroyed(stream)) {
    return 0;
  }
  let wreqsBytes = 0;
  if (Array.isArray(stream._wreqs)) {
    for (const req of stream._wreqs) {
      if (!isRecord(req)) {
        continue;
      }
      if (req.buffer instanceof Uint8Array) {
        wreqsBytes += req.buffer.byteLength;
      }
      if (Array.isArray(req.buffers)) {
        for (const chunk of req.buffers) {
          if (chunk instanceof Uint8Array) {
            wreqsBytes += chunk.byteLength;
          }
        }
      }
    }
  }
  const inflight = readFiniteNonNegative(stream.inflight);
  return Math.max(wreqsBytes, inflight);
}

function readProtomuxBatchBytes(mux: unknown): number {
  if (!isRecord(mux) || !Array.isArray(mux._batch) || mux._batch.length === 0) {
    return 0;
  }
  if (!isRecord(mux._batchState)) {
    return 0;
  }
  return readFiniteNonNegative(mux._batchState.end);
}

export function readP2PStreamBufferedBytes(
  stream: unknown,
  mux?: unknown,
): number {
  if (!isRecord(stream) || isStreamClosedOrDestroyed(stream)) {
    return 0;
  }
  let total =
    readProtomuxBatchBytes(mux) +
    readSingleStreamQueueBytes(stream) +
    readUdxUnackedBytes(stream);
  const rawStream = isRecord(stream._rawStream)
    ? stream._rawStream
    : isRecord(stream.rawStream)
      ? stream.rawStream
      : null;
  if (
    rawStream !== null &&
    rawStream !== stream &&
    !isStreamClosedOrDestroyed(rawStream)
  ) {
    total +=
      readSingleStreamQueueBytes(rawStream) + readUdxUnackedBytes(rawStream);
  }
  return total;
}

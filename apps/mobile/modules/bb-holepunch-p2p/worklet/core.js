"use strict";

const IPC_HEADER_BYTES = 9;
const MAX_IPC_PAYLOAD_BYTES = 1 * 1024 * 1024;

const OP_WARMUP = 0x01;
const OP_START_TUNNEL = 0x02;
const OP_STOP_TUNNEL = 0x03;
const OP_SUSPEND = 0x04;
const OP_RESUME = 0x05;
const OP_NETWORK_CHANGED = 0x06;
const OP_SET_RELAY_THROUGH = 0x07;

const EVT_TUNNEL_READY = 0x11;
const EVT_TUNNEL_STATUS = 0x12;
const EVT_TUNNEL_ERROR = 0x13;
const EVT_WORKLET_READY = 0x14;

const CTRL_PROTOCOL = "bb/p2p-ctrl/v1";
const TCP_MUX_PROTOCOL = "bb/p2p-tcp/v1";
const PROTOCOL_VERSION = 1;
const LOOPBACK_IPV4_HOST = "127.0.0.1";

const MAX_CTRL_JSON_BYTES = 8 * 1024;
const MAX_CTRL_BUFFERED_BYTES = 64 * 1024;
const MAX_PING_BYTES = 16;
const MAX_RELAY_HINTS = 16;
const MAX_HOST_BYTES = 128;
const MAX_CACHED_DHT_NODES = 64;
const MAX_CACHED_PEERS = 32;

const MAX_TCP_FRAME_BYTES = 256 * 1024;
const TCP_SEND_CHUNK_BYTES = 64 * 1024;
const DEFAULT_MAX_CONCURRENT_STREAMS = 256;
const DEFAULT_HIGH_WATER_MARK_BYTES = 512 * 1024;
const DEFAULT_LOW_WATER_MARK_BYTES = 256 * 1024;
const DEFAULT_MAX_TRANSPORT_BUFFERED_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_STREAM_WRITABLE_BYTES = 1 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_WRITABLE_BYTES = 4 * 1024 * 1024;
const DRAIN_RECHECK_INTERVAL_MS = 25;
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;

const CANONICAL_B64URL_32B_RE = /^[A-Za-z0-9_-]{43}$/;
const HEX_32B_RE = /^[0-9a-fA-F]{64}$/;

function encodeBase64Url(b4a, bytes) {
  return b4a
    .toString(bytes, "base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function decodeBase64Url32(b4a, encoded) {
  if (typeof encoded !== "string" || !CANONICAL_B64URL_32B_RE.test(encoded)) {
    throw new Error("Invalid canonical base64url 32-byte key");
  }
  const padded = `${encoded.replace(/-/g, "+").replace(/_/g, "/")}=`;
  const bytes = b4a.from(padded, "base64");
  if (bytes.byteLength !== 32 || encodeBase64Url(b4a, bytes) !== encoded) {
    throw new Error("Non-canonical base64url 32-byte key");
  }
  return bytes;
}

function parseRelayThroughKey(b4a, raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (HEX_32B_RE.test(trimmed)) {
    return b4a.from(trimmed, "hex");
  }
  if (CANONICAL_B64URL_32B_RE.test(trimmed)) {
    return decodeBase64Url32(b4a, trimmed);
  }
  const decoded = b4a.from(trimmed, "base64");
  if (decoded.byteLength === 32) {
    return decoded;
  }
  return null;
}

function encodeIpcFrame(b4a, op, tunnelId, payload) {
  const body = payload ? b4a.from(payload) : b4a.alloc(0);
  const frame = b4a.allocUnsafe(IPC_HEADER_BYTES + body.byteLength);
  frame[0] = op & 0xff;
  b4a.writeUInt32BE(frame, tunnelId >>> 0, 1);
  b4a.writeUInt32BE(frame, body.byteLength >>> 0, 5);
  if (body.byteLength > 0) {
    b4a.copy(body, frame, IPC_HEADER_BYTES);
  }
  return frame;
}

function createIpcFrameDecoder(b4a, onFrame) {
  let buf = b4a.alloc(0);
  return function push(chunk) {
    const incoming = b4a.from(chunk);
    buf = buf.byteLength > 0 ? b4a.concat([buf, incoming]) : incoming;
    let offset = 0;
    while (buf.byteLength - offset >= IPC_HEADER_BYTES) {
      const op = buf[offset];
      const tunnelId = b4a.readUInt32BE(buf, offset + 1);
      const len = b4a.readUInt32BE(buf, offset + 5);
      if (len > MAX_IPC_PAYLOAD_BYTES) {
        buf = b4a.alloc(0);
        return;
      }
      if (buf.byteLength - offset < IPC_HEADER_BYTES + len) {
        break;
      }
      const payload = buf.subarray(
        offset + IPC_HEADER_BYTES,
        offset + IPC_HEADER_BYTES + len,
      );
      offset += IPC_HEADER_BYTES + len;
      onFrame(op, tunnelId, payload);
    }
    buf = offset > 0 ? buf.subarray(offset) : buf;
  };
}

function isValidAddr(entry) {
  return (
    entry &&
    typeof entry === "object" &&
    typeof entry.host === "string" &&
    entry.host.length > 0 &&
    entry.host.length <= MAX_HOST_BYTES &&
    typeof entry.port === "number" &&
    Number.isInteger(entry.port) &&
    entry.port > 0 &&
    entry.port <= 65535
  );
}

function sanitizeAddrs(list, limit) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!isValidAddr(item)) continue;
    const key = `${item.host}:${item.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ host: item.host, port: item.port });
    if (out.length >= limit) break;
  }
  return out;
}

function readPositiveNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

function readStreamLayerBytes(stream) {
  if (!stream || typeof stream !== "object") return 0;
  let total = readPositiveNumber(stream.writableLength);
  if (stream._writableState) {
    const stateBuffered = readPositiveNumber(stream._writableState.buffered);
    if (stateBuffered > total) total = stateBuffered;
  }
  total += readPositiveNumber(stream.inflight);
  if (Array.isArray(stream._wreqs)) {
    for (const req of stream._wreqs) {
      if (req && req.buffer && typeof req.buffer.byteLength === "number") {
        total += req.buffer.byteLength;
      }
    }
  }
  return total;
}

function readP2PStreamBufferedBytes(stream, mux) {
  let total = readStreamLayerBytes(stream);
  const raw = stream ? stream._rawStream || stream.rawStream : null;
  if (raw && raw !== stream) {
    total += readStreamLayerBytes(raw);
  }
  if (mux && mux._batchState) {
    total += readPositiveNumber(mux._batchState.end);
  }
  return total;
}

function toNonFatalWireError(error) {
  if (
    error instanceof RangeError ||
    error instanceof TypeError ||
    error instanceof SyntaxError ||
    error instanceof ReferenceError
  ) {
    return new Error(`Malformed wire frame: ${error.message}`);
  }
  return error instanceof Error ? error : new Error(String(error));
}

function createWirePrimitives(b4a, c, Protomux) {
  function wrapSafeCodec(codec) {
    return {
      preencode(state, value) {
        codec.preencode(state, value);
      },
      encode(state, value) {
        codec.encode(state, value);
      },
      decode(state) {
        try {
          return codec.decode(state);
        } catch (error) {
          throw toNonFatalWireError(error);
        }
      },
    };
  }

  const safeUintCodec = wrapSafeCodec({
    preencode(state, value) {
      c.uint.preencode(state, value);
    },
    encode(state, value) {
      c.uint.encode(state, value);
    },
    decode(state) {
      if (!state.buffer || state.start >= state.end) {
        throw new Error("Truncated uint frame");
      }
      return c.uint.decode(state);
    },
  });

  function createBoundedBufferCodec(maxBytes) {
    return wrapSafeCodec({
      preencode(state, value) {
        if (value.byteLength > maxBytes) {
          throw new Error(
            `Buffer length ${value.byteLength} exceeds limit ${maxBytes}`,
          );
        }
        c.uint.preencode(state, value.byteLength);
        state.end += value.byteLength;
      },
      encode(state, value) {
        if (value.byteLength > maxBytes) {
          throw new Error(
            `Buffer length ${value.byteLength} exceeds limit ${maxBytes}`,
          );
        }
        c.uint.encode(state, value.byteLength);
        if (!state.buffer) {
          throw new Error("Missing encode target buffer");
        }
        state.buffer.set(value, state.start);
        state.start += value.byteLength;
      },
      decode(state) {
        const length = safeUintCodec.decode(state);
        if (length > maxBytes) {
          throw new Error(
            `Decoded buffer length ${length} exceeds ${maxBytes}`,
          );
        }
        if (!state.buffer || state.start + length > state.end) {
          throw new Error("Truncated bounded buffer payload");
        }
        const slice = state.buffer.subarray(state.start, state.start + length);
        state.start += length;
        return Uint8Array.from(slice);
      },
    });
  }

  function createBoundedStringCodec(maxBytes) {
    const bytesCodec = createBoundedBufferCodec(maxBytes);
    return wrapSafeCodec({
      preencode(state, value) {
        bytesCodec.preencode(state, b4a.from(value, "utf8"));
      },
      encode(state, value) {
        bytesCodec.encode(state, b4a.from(value, "utf8"));
      },
      decode(state) {
        return b4a.toString(bytesCodec.decode(state), "utf8");
      },
    });
  }

  function createRelayHintsCodec() {
    const hostCodec = createBoundedStringCodec(MAX_HOST_BYTES);
    return wrapSafeCodec({
      preencode(state, value) {
        const count = Math.min(value.length, MAX_RELAY_HINTS);
        c.uint.preencode(state, count);
        for (let i = 0; i < count; i += 1) {
          hostCodec.preencode(state, value[i].host);
          c.uint16.preencode(state, value[i].port);
        }
      },
      encode(state, value) {
        const count = Math.min(value.length, MAX_RELAY_HINTS);
        c.uint.encode(state, count);
        for (let i = 0; i < count; i += 1) {
          hostCodec.encode(state, value[i].host);
          c.uint16.encode(state, value[i].port);
        }
      },
      decode(state) {
        const count = safeUintCodec.decode(state);
        if (count > MAX_RELAY_HINTS) {
          throw new Error(
            `Relay hint count ${count} exceeds ${MAX_RELAY_HINTS}`,
          );
        }
        const out = [];
        for (let i = 0; i < count; i += 1) {
          const host = hostCodec.decode(state);
          if (!state.buffer || state.start + 2 > state.end) {
            throw new Error("Truncated relay hint port");
          }
          const port = c.uint16.decode(state);
          if (host.length > 0 && port > 0 && port <= 65535) {
            out.push({ host, port });
          }
        }
        return out;
      },
    });
  }

  function createTcpDataFrameCodec(maxChunkBytes) {
    const chunkCodec = createBoundedBufferCodec(maxChunkBytes);
    return wrapSafeCodec({
      preencode(state, value) {
        c.uint.preencode(state, value.streamId);
        chunkCodec.preencode(state, value.chunk);
      },
      encode(state, value) {
        c.uint.encode(state, value.streamId);
        chunkCodec.encode(state, value.chunk);
      },
      decode(state) {
        const streamId = safeUintCodec.decode(state);
        const chunk = chunkCodec.decode(state);
        return { streamId, chunk };
      },
    });
  }

  function createTcpResetFrameCodec() {
    return wrapSafeCodec({
      preencode(state, value) {
        c.uint.preencode(state, value.streamId);
        c.uint16.preencode(state, value.code);
      },
      encode(state, value) {
        c.uint.encode(state, value.streamId);
        c.uint16.encode(state, value.code);
      },
      decode(state) {
        const streamId = safeUintCodec.decode(state);
        if (!state.buffer || state.start + 2 > state.end) {
          throw new Error("Truncated TCP reset frame");
        }
        const code = c.uint16.decode(state);
        return { streamId, code };
      },
    });
  }

  class SafeProtomux extends Protomux {
    constructor(stream, onWireFault) {
      super(stream);
      this._onWireFault = onWireFault;
    }

    _safeDestroy(error) {
      this._destroying = true;
      const normalized = toNonFatalWireError(error);
      try {
        this.stream.destroy(normalized);
      } catch {
        // Ignore stream destroy errors.
      }
      if (typeof this._onWireFault === "function") {
        this._onWireFault(normalized);
      }
    }

    _warn(error) {
      try {
        this.stream.emit("warning", toNonFatalWireError(error));
      } catch {
        // Ignore warning listener failures.
      }
    }
  }

  return {
    safeUintCodec,
    createBoundedBufferCodec,
    createBoundedStringCodec,
    createRelayHintsCodec,
    createTcpDataFrameCodec,
    createTcpResetFrameCodec,
    createIsolatedProtomux(stream, onWireFault) {
      return new SafeProtomux(stream, onWireFault);
    },
  };
}

function parseAuthResponse(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.ok !== "boolean"
    ) {
      return null;
    }
    return {
      ok: parsed.ok,
      ...(typeof parsed.deviceId === "string"
        ? { deviceId: parsed.deviceId }
        : {}),
      ...(typeof parsed.code === "string" ? { code: parsed.code } : {}),
      ...(typeof parsed.error === "string" ? { error: parsed.error } : {}),
    };
  } catch {
    return null;
  }
}

function createTcpMultiplexer(wire, b4a, options) {
  const mux = options.mux;
  const stream = options.stream;
  const maxConcurrentStreams =
    options.maxConcurrentStreams ?? DEFAULT_MAX_CONCURRENT_STREAMS;
  const highWaterMarkBytes =
    options.highWaterMarkBytes ?? DEFAULT_HIGH_WATER_MARK_BYTES;
  const lowWaterMarkBytes = Math.min(
    options.lowWaterMarkBytes ?? DEFAULT_LOW_WATER_MARK_BYTES,
    highWaterMarkBytes,
  );
  const maxTransportBufferedBytes = Math.max(
    options.maxTransportBufferedBytes ?? DEFAULT_MAX_TRANSPORT_BUFFERED_BYTES,
    highWaterMarkBytes,
  );
  const maxStreamWritableBytes =
    options.maxStreamWritableBytes ?? DEFAULT_MAX_STREAM_WRITABLE_BYTES;
  const maxTotalWritableBytes = Math.max(
    options.maxTotalWritableBytes ?? DEFAULT_MAX_TOTAL_WRITABLE_BYTES,
    maxStreamWritableBytes,
  );
  const inboundPauseHighWaterBytes = Math.max(
    16 * 1024,
    Math.floor(maxTotalWritableBytes / 2),
  );
  const inboundPauseLowWaterBytes = Math.max(
    8 * 1024,
    Math.floor(inboundPauseHighWaterBytes / 2),
  );
  const onClose = options.onClose;

  const streams = new Map();
  let nextStreamId = 1;
  let opened = false;
  let closed = false;
  let transportPaused = false;
  let inboundTransportPaused = false;
  let drainRecheckTimer = null;
  let inboundResumeTimer = null;

  let resolveOpen;
  let rejectOpen;
  let openSettled = false;
  const openPromise = new Promise((resolve, reject) => {
    resolveOpen = resolve;
    rejectOpen = reject;
  });
  openPromise.catch(() => {});

  function getSocketWritableLength(socket) {
    if (!socket || socket.destroyed) return 0;
    if (typeof socket.writableLength === "number") {
      return socket.writableLength;
    }
    if (
      socket._writableState &&
      typeof socket._writableState.buffered === "number"
    ) {
      return socket._writableState.buffered;
    }
    return 0;
  }

  function totalInboundWritableBytes() {
    let total = 0;
    for (const entry of streams.values()) {
      if (!entry.closed && !entry.socket.destroyed) {
        total += getSocketWritableLength(entry.socket);
      }
    }
    return total;
  }

  function clearDrainRecheck() {
    if (drainRecheckTimer !== null) {
      clearTimeout(drainRecheckTimer);
      drainRecheckTimer = null;
    }
  }

  function clearInboundResumeRecheck() {
    if (inboundResumeTimer !== null) {
      clearTimeout(inboundResumeTimer);
      inboundResumeTimer = null;
    }
  }

  function abortSocket(socket) {
    if (!socket || socket.destroyed) return;
    if (typeof socket.resetAndDestroy === "function") {
      try {
        socket.resetAndDestroy();
        return;
      } catch {
        // Fall through to destroy.
      }
    }
    try {
      socket.destroy();
    } catch {
      // Ignore destroy errors.
    }
  }

  function maybeResumeInboundTransport() {
    if (closed || !inboundTransportPaused) return;
    if (totalInboundWritableBytes() <= inboundPauseLowWaterBytes) {
      inboundTransportPaused = false;
      clearInboundResumeRecheck();
      try {
        stream.resume();
      } catch {
        // Ignore resume errors.
      }
    }
  }

  function scheduleInboundResumeRecheck() {
    if (closed || !inboundTransportPaused || inboundResumeTimer !== null) {
      return;
    }
    inboundResumeTimer = setTimeout(() => {
      inboundResumeTimer = null;
      maybeResumeInboundTransport();
      if (inboundTransportPaused && !closed) {
        scheduleInboundResumeRecheck();
      }
    }, DRAIN_RECHECK_INTERVAL_MS);
    if (typeof inboundResumeTimer.unref === "function") {
      inboundResumeTimer.unref();
    }
  }

  function maybePauseInboundTransport() {
    if (closed || inboundTransportPaused) return;
    if (totalInboundWritableBytes() >= inboundPauseHighWaterBytes) {
      inboundTransportPaused = true;
      try {
        stream.pause();
      } catch {
        // Ignore pause errors.
      }
      scheduleInboundResumeRecheck();
    }
  }

  function maybeResumeTransport() {
    if (closed || !transportPaused) return;
    if (readP2PStreamBufferedBytes(stream, mux) > lowWaterMarkBytes) {
      return;
    }
    transportPaused = false;
    clearDrainRecheck();
    for (const entry of streams.values()) {
      if (!entry.remotePaused && !entry.closed) {
        try {
          entry.socket.resume();
        } catch {
          // Ignore resume errors.
        }
      }
    }
  }

  function scheduleDrainRecheck() {
    if (closed || !transportPaused || drainRecheckTimer !== null) return;
    drainRecheckTimer = setTimeout(() => {
      drainRecheckTimer = null;
      maybeResumeTransport();
      if (transportPaused && !closed) {
        scheduleDrainRecheck();
      }
    }, DRAIN_RECHECK_INTERVAL_MS);
    if (typeof drainRecheckTimer.unref === "function") {
      drainRecheckTimer.unref();
    }
  }

  function pauseOutboundTransport() {
    if (closed || transportPaused) return;
    transportPaused = true;
    for (const entry of streams.values()) {
      try {
        entry.socket.pause();
      } catch {
        // Ignore pause errors.
      }
    }
    scheduleDrainRecheck();
  }

  function handleTransportDrain() {
    maybeResumeTransport();
  }

  function handleTransportClose() {
    handleChannelClosed();
  }

  function getRawStream() {
    const raw = stream ? stream._rawStream || stream.rawStream || null : null;
    return raw && raw !== stream ? raw : null;
  }

  function handleChannelClosed() {
    if (closed) return;
    closed = true;
    opened = false;
    clearDrainRecheck();
    clearInboundResumeRecheck();
    if (typeof stream.off === "function") {
      stream.off("drain", handleTransportDrain);
      stream.off("close", handleTransportClose);
    } else if (typeof stream.removeListener === "function") {
      stream.removeListener("drain", handleTransportDrain);
      stream.removeListener("close", handleTransportClose);
    }
    const raw = getRawStream();
    if (raw && typeof raw.off === "function") {
      raw.off("drain", handleTransportDrain);
    } else if (raw && typeof raw.removeListener === "function") {
      raw.removeListener("drain", handleTransportDrain);
    }
    if (inboundTransportPaused) {
      inboundTransportPaused = false;
      try {
        stream.resume();
      } catch {
        // Ignore resume errors.
      }
    }
    for (const entry of Array.from(streams.values())) {
      entry.closed = true;
      abortSocket(entry.socket);
    }
    streams.clear();
    if (!openSettled) {
      openSettled = true;
      rejectOpen(new Error("TCP multiplexer closed before opening"));
    }
    if (typeof onClose === "function") {
      onClose();
    }
  }

  const channel = mux.createChannel({
    protocol: TCP_MUX_PROTOCOL,
    unique: true,
    handshake: wire.safeUintCodec,
    onopen: () => {
      opened = true;
      if (!openSettled) {
        openSettled = true;
        resolveOpen();
      }
    },
    ondrain: () => {
      maybeResumeTransport();
    },
    onclose: () => {
      handleChannelClosed();
    },
    ondestroy: () => {
      handleChannelClosed();
    },
  });

  if (!channel) {
    throw new Error(`Protomux channel ${TCP_MUX_PROTOCOL} already exists`);
  }

  function safeSend(action) {
    if (closed || !opened) return false;
    if (readP2PStreamBufferedBytes(stream, mux) > maxTransportBufferedBytes) {
      handleChannelClosed();
      return false;
    }
    try {
      const result = action();
      const postBuffered = readP2PStreamBufferedBytes(stream, mux);
      if (postBuffered > maxTransportBufferedBytes) {
        handleChannelClosed();
        return false;
      }
      if (result === false || postBuffered >= highWaterMarkBytes) {
        pauseOutboundTransport();
        return false;
      }
      return true;
    } catch {
      handleChannelClosed();
      return false;
    }
  }

  function maybeFinalizeHalfClosed(entry) {
    if (
      entry.closed ||
      !entry.localEnded ||
      !entry.remoteEnded ||
      !entry.localFinished
    ) {
      return;
    }
    entry.closed = true;
    streams.delete(entry.streamId);
    if (!entry.socket.destroyed) {
      try {
        entry.socket.destroy();
      } catch {
        // Ignore destroy errors.
      }
    }
    maybeResumeInboundTransport();
  }

  function cleanupStream(streamId, sendReset) {
    const entry = streams.get(streamId);
    if (!entry || entry.closed) return;
    entry.closed = true;
    streams.delete(streamId);
    if (sendReset) {
      safeSend(() => resetMsg.send({ streamId, code: 2 }));
      abortSocket(entry.socket);
    } else if (!entry.socket.destroyed) {
      try {
        entry.socket.destroy();
      } catch {
        // Ignore destroy errors.
      }
    }
    maybeResumeInboundTransport();
  }

  // Exact message order matching packages/holepunch-p2p/src/tcp-mux.ts:
  // 0: open, 1: data, 2: end, 3: reset, 4: pause, 5: resume
  const openMsg = channel.addMessage({
    encoding: wire.safeUintCodec,
    onmessage: (streamId) => {
      // Client does not accept remote-initiated inbound TCP opens.
      safeSend(() => resetMsg.send({ streamId, code: 1 }));
    },
  });

  const dataMsg = channel.addMessage({
    encoding: wire.createTcpDataFrameCodec(MAX_TCP_FRAME_BYTES),
    onmessage: (frame) => {
      const entry = streams.get(frame.streamId);
      if (!entry || entry.closed || entry.remoteEnded) return;
      if (entry.socket.destroyed || entry.socket.writable === false) {
        cleanupStream(frame.streamId, true);
        return;
      }
      const projectedStreamBytes =
        getSocketWritableLength(entry.socket) + frame.chunk.byteLength;
      const projectedTotalBytes =
        totalInboundWritableBytes() + frame.chunk.byteLength;
      if (
        projectedStreamBytes > maxStreamWritableBytes ||
        projectedTotalBytes > maxTotalWritableBytes
      ) {
        cleanupStream(frame.streamId, true);
        return;
      }
      const ok = entry.socket.write(frame.chunk, () => {
        maybeResumeInboundTransport();
      });
      if (!ok && !entry.localWritePaused) {
        entry.localWritePaused = true;
        safeSend(() => pauseMsg.send(frame.streamId));
        entry.socket.once("drain", () => {
          if (entry.closed || closed) return;
          entry.localWritePaused = false;
          safeSend(() => resumeMsg.send(frame.streamId));
          maybeResumeInboundTransport();
        });
      }
      maybePauseInboundTransport();
    },
  });

  const endMsg = channel.addMessage({
    encoding: wire.safeUintCodec,
    onmessage: (streamId) => {
      const entry = streams.get(streamId);
      if (!entry || entry.closed || entry.remoteEnded) return;
      entry.remoteEnded = true;
      if (!entry.socket.destroyed && entry.socket.writable !== false) {
        try {
          entry.socket.end();
        } catch {
          entry.localFinished = true;
        }
      } else {
        entry.localFinished = true;
      }
      maybeFinalizeHalfClosed(entry);
    },
  });

  const resetMsg = channel.addMessage({
    encoding: wire.createTcpResetFrameCodec(),
    onmessage: (frame) => {
      const entry = streams.get(frame.streamId);
      if (!entry || entry.closed) return;
      entry.closed = true;
      entry.localEnded = true;
      entry.remoteEnded = true;
      entry.localFinished = true;
      streams.delete(frame.streamId);
      abortSocket(entry.socket);
      maybeResumeInboundTransport();
    },
  });

  const pauseMsg = channel.addMessage({
    encoding: wire.safeUintCodec,
    onmessage: (streamId) => {
      const entry = streams.get(streamId);
      if (!entry || entry.closed) return;
      entry.remotePaused = true;
      try {
        entry.socket.pause();
      } catch {
        // Ignore pause errors.
      }
    },
  });

  const resumeMsg = channel.addMessage({
    encoding: wire.safeUintCodec,
    onmessage: (streamId) => {
      const entry = streams.get(streamId);
      if (!entry || entry.closed) return;
      entry.remotePaused = false;
      if (!transportPaused) {
        try {
          entry.socket.resume();
        } catch {
          // Ignore resume errors.
        }
      }
    },
  });

  stream.on("drain", handleTransportDrain);
  stream.on("close", handleTransportClose);
  const rawStream = getRawStream();
  if (rawStream && typeof rawStream.on === "function") {
    rawStream.on("drain", handleTransportDrain);
  }

  function sendChunkedData(streamId, bytes) {
    if (bytes.byteLength <= TCP_SEND_CHUNK_BYTES) {
      safeSend(() => dataMsg.send({ streamId, chunk: bytes }));
      return;
    }
    for (
      let offset = 0;
      offset < bytes.byteLength;
      offset += TCP_SEND_CHUNK_BYTES
    ) {
      const end = Math.min(offset + TCP_SEND_CHUNK_BYTES, bytes.byteLength);
      const slice = bytes.subarray(offset, end);
      safeSend(() => dataMsg.send({ streamId, chunk: slice }));
      if (closed) return;
    }
  }

  function checkTransportBackpressure() {
    if (closed) return;
    const buffered = readP2PStreamBufferedBytes(stream, mux);
    if (buffered > maxTransportBufferedBytes) {
      handleChannelClosed();
      return;
    }
    if (buffered >= highWaterMarkBytes) {
      pauseOutboundTransport();
    }
  }

  return {
    open() {
      if (closed) return;
      channel.open(PROTOCOL_VERSION);
    },
    whenOpen() {
      return openPromise;
    },
    attachOutboundSocket(socket) {
      socket.on("error", () => {});
      if (!opened || closed || streams.size >= maxConcurrentStreams) {
        abortSocket(socket);
        return null;
      }
      const streamId = nextStreamId;
      nextStreamId += 1;
      const entry = {
        streamId,
        socket,
        localEnded: false,
        remoteEnded: false,
        localFinished: false,
        localWritePaused: false,
        remotePaused: false,
        closed: false,
      };
      streams.set(streamId, entry);

      socket.on("data", (chunk) => {
        if (entry.closed || closed) return;
        const bytes =
          typeof chunk === "string"
            ? Uint8Array.from(b4a.from(chunk, "utf8"))
            : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        sendChunkedData(streamId, bytes);
        checkTransportBackpressure();
      });

      socket.on("end", () => {
        if (entry.closed || entry.localEnded) return;
        entry.localEnded = true;
        safeSend(() => endMsg.send(streamId));
        maybeFinalizeHalfClosed(entry);
      });

      socket.on("finish", () => {
        if (entry.closed) return;
        entry.localFinished = true;
        maybeFinalizeHalfClosed(entry);
        maybeResumeInboundTransport();
      });

      socket.on("error", () => {
        if (entry.closed) return;
        cleanupStream(streamId, true);
      });

      socket.on("close", (hadError) => {
        if (entry.closed) return;
        const needsReset =
          Boolean(hadError) || !entry.localEnded || !entry.remoteEnded;
        cleanupStream(streamId, needsReset);
      });

      if (transportPaused) {
        try {
          socket.pause();
        } catch {
          // Ignore pause errors.
        }
      }
      safeSend(() => openMsg.send(streamId));
      return streamId;
    },
    close() {
      if (closed) return;
      handleChannelClosed();
      try {
        channel.close();
      } catch {
        // Ignore close errors.
      }
    },
  };
}

function createWorkletEngine(options) {
  const { ipc, storageDir = null, deps, bootstrap, dhtHost } = options;
  const connectTimeoutMs =
    options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const { fs, path, net, crypto, b4a, c, HyperDHT, Protomux } = deps;

  const wire = createWirePrimitives(b4a, c, Protomux);

  const keypairPath = storageDir
    ? path.join(storageDir, "bb-p2p-client-keypair.json")
    : null;
  const dhtCachePath = storageDir
    ? path.join(storageDir, "bb-p2p-dht-nodes.json")
    : null;
  const peerRelaysPath = storageDir
    ? path.join(storageDir, "bb-p2p-peer-relays.json")
    : null;

  function readJsonFileSafe(filePath) {
    if (!filePath) return null;
    try {
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch {
      return null;
    }
  }

  function writeJsonFileSafe(filePath, value, mode) {
    if (!filePath) return;
    try {
      const dir = path.dirname(filePath);
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch {
        // Directory may already exist.
      }
      const tmp = `${filePath}.${process.pid || 0}.${Date.now()}.tmp`;
      const content = `${JSON.stringify(value)}\n`;
      if (mode !== undefined) {
        fs.writeFileSync(tmp, content, { encoding: "utf8", mode });
        if (typeof fs.chmodSync === "function") {
          try {
            fs.chmodSync(tmp, mode);
          } catch {
            // Best-effort permission lock.
          }
        }
      } else {
        fs.writeFileSync(tmp, content, "utf8");
      }
      fs.renameSync(tmp, filePath);
    } catch {
      // Best-effort cache write.
    }
  }

  function loadOrCreateClientKeypair() {
    if (!keypairPath) {
      const generated = HyperDHT.keyPair();
      return {
        publicKey: Uint8Array.from(generated.publicKey),
        secretKey: Uint8Array.from(generated.secretKey),
        publicKeyB64Url: encodeBase64Url(b4a, generated.publicKey),
      };
    }

    let raw = null;
    try {
      raw = fs.readFileSync(keypairPath, "utf8");
    } catch (error) {
      if (!error || error.code !== "ENOENT") {
        throw new Error(
          `Refusing to regenerate client P2P keypair after read error: ${error && error.message ? error.message : String(error)}`,
        );
      }
    }

    if (raw !== null) {
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.v !== 1 || typeof parsed.seedB64Url !== "string") {
        throw new Error("Persisted client P2P keypair is malformed");
      }
      const seed = decodeBase64Url32(b4a, parsed.seedB64Url);
      const derived = HyperDHT.keyPair(seed);
      return {
        publicKey: Uint8Array.from(derived.publicKey),
        secretKey: Uint8Array.from(derived.secretKey),
        publicKeyB64Url: encodeBase64Url(b4a, derived.publicKey),
      };
    }

    const seed =
      crypto && typeof crypto.randomBytes === "function"
        ? b4a.from(crypto.randomBytes(32))
        : b4a.from(HyperDHT.keyPair().secretKey.subarray(0, 32));
    const derived = HyperDHT.keyPair(seed);
    writeJsonFileSafe(
      keypairPath,
      {
        v: 1,
        seedB64Url: encodeBase64Url(b4a, seed),
        publicKeyB64Url: encodeBase64Url(b4a, derived.publicKey),
      },
      0o600,
    );
    return {
      publicKey: Uint8Array.from(derived.publicKey),
      secretKey: Uint8Array.from(derived.secretKey),
      publicKeyB64Url: encodeBase64Url(b4a, derived.publicKey),
    };
  }

  function loadCachedNodes() {
    if (bootstrap !== undefined) return [];
    const parsed = readJsonFileSafe(dhtCachePath);
    if (!parsed || parsed.v !== 1) return [];
    return sanitizeAddrs(parsed.nodes, MAX_CACHED_DHT_NODES);
  }

  function loadPeerRelays() {
    const map = new Map();
    const parsed = readJsonFileSafe(peerRelaysPath);
    if (
      !parsed ||
      parsed.v !== 1 ||
      !parsed.peers ||
      typeof parsed.peers !== "object"
    ) {
      return map;
    }
    for (const [peerHex, addrs] of Object.entries(parsed.peers)) {
      if (!HEX_32B_RE.test(peerHex)) continue;
      const clean = sanitizeAddrs(addrs, MAX_RELAY_HINTS);
      if (clean.length > 0) {
        map.set(peerHex.toLowerCase(), clean);
      }
      if (map.size >= MAX_CACHED_PEERS) break;
    }
    return map;
  }

  const clientKeypair = loadOrCreateClientKeypair();
  const peerRelays = loadPeerRelays();
  let relayThroughKey = null;
  let dhtSuspended = false;
  let engineDestroyed = false;
  let lifecycleChain = Promise.resolve();

  const initialNodes = loadCachedNodes();
  const dhtOptions = {
    ephemeral: true,
    ...(bootstrap !== undefined ? { bootstrap } : {}),
    ...(dhtHost !== undefined ? { host: dhtHost } : {}),
    ...(bootstrap === undefined && initialNodes.length > 0
      ? { nodes: initialNodes }
      : {}),
  };
  const dht = new HyperDHT(dhtOptions);
  if (typeof dht.on === "function") {
    dht.on("error", () => {});
  }

  const tunnels = new Map();
  const pendingStarts = new Set();
  const cancelledStarts = new Set();

  function emitEvent(op, tunnelId, data) {
    if (engineDestroyed) return;
    try {
      const payload = b4a.from(JSON.stringify(data), "utf8");
      ipc.write(encodeIpcFrame(b4a, op, tunnelId, payload));
    } catch {
      // Ignore IPC write failure during shutdown.
    }
  }

  function saveDhtNodes() {
    if (bootstrap !== undefined || engineDestroyed) return;
    try {
      const nodes = sanitizeAddrs(
        dht.toArray({ limit: MAX_CACHED_DHT_NODES }),
        MAX_CACHED_DHT_NODES,
      );
      if (nodes.length > 0) {
        writeJsonFileSafe(dhtCachePath, { v: 1, nodes });
      }
    } catch {
      // Best-effort cache write.
    }
  }

  function savePeerRelays(peerHex, hints) {
    const clean = sanitizeAddrs(hints, MAX_RELAY_HINTS);
    if (clean.length === 0) return;
    const key = peerHex.toLowerCase();
    const existing = peerRelays.get(key);
    if (existing && JSON.stringify(existing) === JSON.stringify(clean)) {
      return;
    }
    peerRelays.delete(key);
    peerRelays.set(key, clean);
    while (peerRelays.size > MAX_CACHED_PEERS) {
      const oldest = peerRelays.keys().next().value;
      peerRelays.delete(oldest);
    }
    const peers = {};
    for (const [k, v] of peerRelays.entries()) {
      peers[k] = v;
    }
    writeJsonFileSafe(peerRelaysPath, { v: 1, peers });
  }

  dht
    .ready()
    .then(() => {
      saveDhtNodes();
      emitEvent(EVT_WORKLET_READY, 0, {
        clientPublicKey: clientKeypair.publicKeyB64Url,
      });
    })
    .catch(() => {});

  function runLifecycle(task) {
    lifecycleChain = lifecycleChain.then(task, task).catch(() => {});
    return lifecycleChain;
  }

  function listenLoopback(server, requestedPort, onReady, onFail) {
    let settled = false;
    let triedFallback = false;

    const cleanup = () => {
      if (typeof server.off === "function") {
        server.off("error", onListenError);
        server.off("listening", onListening);
      } else if (typeof server.removeListener === "function") {
        server.removeListener("error", onListenError);
        server.removeListener("listening", onListening);
      }
    };

    const onListenError = (error) => {
      if (settled) return;
      if (
        !triedFallback &&
        requestedPort !== 0 &&
        error &&
        error.code === "EADDRINUSE"
      ) {
        triedFallback = true;
        try {
          server.listen(0, LOOPBACK_IPV4_HOST);
          return;
        } catch (fallbackErr) {
          settled = true;
          cleanup();
          onFail(
            fallbackErr instanceof Error
              ? fallbackErr
              : new Error(String(fallbackErr)),
          );
          return;
        }
      }
      settled = true;
      cleanup();
      onFail(error instanceof Error ? error : new Error(String(error)));
    };

    const onListening = () => {
      if (settled) return;
      settled = true;
      cleanup();
      server.on("error", () => {});
      const addr = server.address();
      const boundPort =
        addr && typeof addr === "object" && typeof addr.port === "number"
          ? addr.port
          : 0;
      if (boundPort <= 0) {
        onFail(new Error("Loopback TCP server failed to resolve bound port"));
        return;
      }
      onReady(boundPort);
    };

    server.on("error", onListenError);
    server.on("listening", onListening);
    try {
      server.listen(requestedPort, LOOPBACK_IPV4_HOST);
    } catch (error) {
      onListenError(error);
    }
  }

  function closeTunnelState(state, reason, emitCloseEvent) {
    if (state.closed) return;
    state.closed = true;
    tunnels.delete(state.tunnelId);
    if (state.timeoutTimer !== null) {
      clearTimeout(state.timeoutTimer);
      state.timeoutTimer = null;
    }
    if (state.tcpMux) {
      try {
        state.tcpMux.close();
      } catch {
        // Ignore mux close errors.
      }
      state.tcpMux = null;
    }
    for (const socket of Array.from(state.localSockets)) {
      try {
        socket.destroy();
      } catch {
        // Ignore socket destroy errors.
      }
    }
    state.localSockets.clear();
    if (state.localServer) {
      const srv = state.localServer;
      state.localServer = null;
      try {
        srv.close(() => {});
      } catch {
        // Ignore server close errors.
      }
    }
    if (state.ctrlChannel) {
      try {
        state.ctrlChannel.close();
      } catch {
        // Ignore control channel close errors.
      }
      state.ctrlChannel = null;
    }
    if (state.conn) {
      try {
        state.conn.destroy();
      } catch {
        // Ignore conn destroy errors.
      }
      state.conn = null;
    }
    if (emitCloseEvent) {
      emitEvent(EVT_TUNNEL_STATUS, state.tunnelId, {
        status: "closed",
        ...(reason ? { reason } : {}),
        clientPublicKey: clientKeypair.publicKeyB64Url,
      });
    }
  }

  function handleStartTunnel(tunnelId, rawPayload) {
    if (engineDestroyed) return;
    let params;
    try {
      params = JSON.parse(b4a.toString(rawPayload, "utf8"));
    } catch {
      emitEvent(EVT_TUNNEL_ERROR, tunnelId, {
        status: "error",
        code: "invalid_payload",
        message: "Invalid tunnel start JSON payload",
        fatal: true,
      });
      return;
    }

    let serverKeyBytes;
    try {
      serverKeyBytes = decodeBase64Url32(b4a, params.serverPublicKey);
    } catch (error) {
      emitEvent(EVT_TUNNEL_ERROR, tunnelId, {
        status: "error",
        code: "invalid_server_key",
        message: error instanceof Error ? error.message : String(error),
        fatal: true,
      });
      return;
    }

    const requestedPort =
      typeof params.localPort === "number" &&
      Number.isInteger(params.localPort) &&
      params.localPort >= 0 &&
      params.localPort <= 65535
        ? params.localPort
        : 0;
    const pairingSecret =
      typeof params.pairingSecret === "string" &&
      params.pairingSecret.length > 0
        ? params.pairingSecret
        : undefined;
    const deviceName =
      typeof params.deviceName === "string" &&
      params.deviceName.trim().length > 0
        ? params.deviceName.trim().slice(0, 128)
        : undefined;

    const existing = tunnels.get(tunnelId);
    if (existing) {
      closeTunnelState(existing, "replaced", false);
    }

    const peerHex = b4a.toString(serverKeyBytes, "hex");
    emitEvent(EVT_TUNNEL_STATUS, tunnelId, {
      status: "connecting",
      clientPublicKey: clientKeypair.publicKeyB64Url,
    });

    const beginConnect = async () => {
      pendingStarts.delete(tunnelId);
      if (cancelledStarts.delete(tunnelId) || engineDestroyed) {
        emitEvent(EVT_TUNNEL_STATUS, tunnelId, {
          status: "closed",
          reason: "cancelled",
        });
        return;
      }

      const state = {
        tunnelId,
        conn: null,
        ctrlChannel: null,
        tcpMux: null,
        localServer: null,
        localSockets: new Set(),
        timeoutTimer: null,
        ready: false,
        closed: false,
      };
      tunnels.set(tunnelId, state);

      const failTunnel = (code, message) => {
        if (state.closed) return;
        emitEvent(EVT_TUNNEL_ERROR, tunnelId, {
          status: "error",
          code,
          message,
          fatal: true,
        });
        closeTunnelState(state, message, true);
      };

      state.timeoutTimer = setTimeout(() => {
        if (!state.ready && !state.closed) {
          failTunnel(
            "timeout",
            `Timed out opening P2P tunnel (${connectTimeoutMs}ms)`,
          );
        }
      }, connectTimeoutMs);
      if (typeof state.timeoutTimer.unref === "function") {
        state.timeoutTimer.unref();
      }

      try {
        await dht.ready();
        if (typeof dht.fullyBootstrapped === "function") {
          await dht.fullyBootstrapped();
        }
      } catch (error) {
        failTunnel(
          "dht_error",
          error instanceof Error ? error.message : String(error),
        );
        return;
      }

      if (state.closed || engineDestroyed) return;

      const cachedRelays = peerRelays.get(peerHex);
      const connectOpts = {
        reusableSocket: true,
        fastOpen: true,
        localConnection: true,
        keyPair: {
          publicKey: b4a.from(clientKeypair.publicKey),
          secretKey: b4a.from(clientKeypair.secretKey),
        },
        ...(cachedRelays && cachedRelays.length > 0
          ? { relayAddresses: cachedRelays }
          : {}),
        ...(relayThroughKey ? { relayThrough: relayThroughKey } : {}),
      };

      const conn = dht.connect(serverKeyBytes, connectOpts);
      state.conn = conn;
      conn.on("error", (err) => {
        if (state.closed) return;
        if (!state.ready) {
          failTunnel(
            "stream_error",
            (err && err.message) || "HyperDHT stream error",
          );
        } else {
          closeTunnelState(
            state,
            (err && err.message) || "HyperDHT stream error",
            true,
          );
        }
      });
      conn.on("close", () => {
        if (state.closed) return;
        if (!state.ready) {
          failTunnel(
            "connection_closed",
            "P2P connection closed before authentication completed",
          );
        } else {
          closeTunnelState(state, "peer_closed", true);
        }
      });

      const mux = wire.createIsolatedProtomux(conn, (err) => {
        if (state.closed) return;
        if (!state.ready) {
          failTunnel("wire_fault", err.message);
        } else {
          closeTunnelState(state, err.message, true);
        }
      });

      const authStringCodec =
        wire.createBoundedStringCodec(MAX_CTRL_JSON_BYTES);
      const pingCodec = wire.createBoundedBufferCodec(MAX_PING_BYTES);

      let authSettled = false;
      let pongMsg = null;
      let authRequestMsg = null;

      const ctrlChannel = mux.createChannel({
        protocol: CTRL_PROTOCOL,
        unique: true,
        handshake: wire.safeUintCodec,
        onopen: () => {
          if (state.closed) return;
          saveDhtNodes();
          const payload = {
            ...(pairingSecret !== undefined ? { secret: pairingSecret } : {}),
            ...(deviceName !== undefined ? { deviceName } : {}),
          };
          try {
            authRequestMsg.send(JSON.stringify(payload));
          } catch (error) {
            failTunnel(
              "auth_send_failed",
              error instanceof Error ? error.message : String(error),
            );
          }
        },
        onclose: () => {
          if (state.closed) return;
          if (!state.ready) {
            failTunnel("ctrl_closed", "Control channel closed before auth");
          } else {
            closeTunnelState(state, "ctrl_closed", true);
          }
        },
        ondestroy: () => {
          if (state.closed) return;
          if (!state.ready) {
            failTunnel(
              "ctrl_destroyed",
              "Control channel destroyed before auth",
            );
          } else {
            closeTunnelState(state, "ctrl_destroyed", true);
          }
        },
      });

      if (!ctrlChannel) {
        failTunnel("ctrl_unavailable", `Failed to open ${CTRL_PROTOCOL}`);
        return;
      }
      state.ctrlChannel = ctrlChannel;

      // Exact message order matching packages/holepunch-p2p/src/server.ts:
      // 0: authRequest, 1: authResponse, 2: ping, 3: pong, 4: relayHints
      authRequestMsg = ctrlChannel.addMessage({
        encoding: authStringCodec,
      });

      ctrlChannel.addMessage({
        encoding: authStringCodec,
        onmessage: (raw) => {
          if (state.closed || authSettled) return;
          authSettled = true;
          const response = parseAuthResponse(raw);
          if (!response) {
            failTunnel(
              "invalid_auth_response",
              "Invalid auth response from peer",
            );
            return;
          }
          if (!response.ok || !response.deviceId) {
            failTunnel(
              response.code || "auth_failed",
              response.error || "Peer authentication rejected",
            );
            return;
          }

          let tcpMux;
          try {
            tcpMux = createTcpMultiplexer(wire, b4a, {
              mux,
              stream: conn,
              onClose: () => {
                if (!state.closed) {
                  closeTunnelState(state, "tcp_mux_closed", true);
                }
              },
            });
          } catch (error) {
            failTunnel(
              "tcp_mux_error",
              error instanceof Error ? error.message : String(error),
            );
            return;
          }

          state.tcpMux = tcpMux;
          tcpMux.open();
          tcpMux
            .whenOpen()
            .then(() => {
              if (state.closed) return;
              const server = net.createServer(
                { allowHalfOpen: true },
                (socket) => {
                  if (state.closed) {
                    try {
                      socket.destroy();
                    } catch {
                      // Ignore.
                    }
                    return;
                  }
                  state.localSockets.add(socket);
                  socket.once("close", () => {
                    state.localSockets.delete(socket);
                  });
                  tcpMux.attachOutboundSocket(socket);
                },
              );
              state.localServer = server;
              listenLoopback(
                server,
                requestedPort,
                (boundPort) => {
                  if (state.closed) {
                    try {
                      server.close(() => {});
                    } catch {
                      // Ignore.
                    }
                    return;
                  }
                  state.ready = true;
                  if (state.timeoutTimer !== null) {
                    clearTimeout(state.timeoutTimer);
                    state.timeoutTimer = null;
                  }
                  emitEvent(EVT_TUNNEL_READY, tunnelId, {
                    port: boundPort,
                    status: "ready",
                    clientPublicKey: clientKeypair.publicKeyB64Url,
                    deviceId: response.deviceId,
                  });
                },
                (listenError) => {
                  failTunnel("loopback_bind_failed", listenError.message);
                },
              );
            })
            .catch((error) => {
              if (!state.closed) {
                failTunnel(
                  "tcp_mux_open_failed",
                  error instanceof Error ? error.message : String(error),
                );
              }
            });
        },
      });

      ctrlChannel.addMessage({
        encoding: pingCodec,
        onmessage: (payload) => {
          if (state.closed || !state.conn || !pongMsg) return;
          if (
            readP2PStreamBufferedBytes(conn, mux) >= MAX_CTRL_BUFFERED_BYTES
          ) {
            return;
          }
          try {
            pongMsg.send(payload);
          } catch {
            closeTunnelState(state, "pong_send_failed", true);
          }
        },
      });

      pongMsg = ctrlChannel.addMessage({
        encoding: pingCodec,
        onmessage: () => {},
      });

      ctrlChannel.addMessage({
        encoding: wire.createRelayHintsCodec(),
        onmessage: (hints) => {
          savePeerRelays(peerHex, hints);
        },
      });

      ctrlChannel.open(PROTOCOL_VERSION);
    };

    if (dhtSuspended) {
      pendingStarts.add(tunnelId);
      void runLifecycle(async () => {
        if (dhtSuspended && typeof dht.resume === "function") {
          dhtSuspended = false;
          await dht.resume();
        }
      }).then(() => {
        void beginConnect();
      });
      return;
    }

    void beginConnect();
  }

  function dispatchCommand(op, tunnelId, payload) {
    if (engineDestroyed) return;
    if (op === OP_WARMUP) {
      emitEvent(EVT_WORKLET_READY, 0, {
        clientPublicKey: clientKeypair.publicKeyB64Url,
      });
      return;
    }
    if (op === OP_SET_RELAY_THROUGH) {
      relayThroughKey =
        payload.byteLength > 0
          ? parseRelayThroughKey(b4a, b4a.toString(payload, "utf8"))
          : null;
      return;
    }
    if (op === OP_SUSPEND) {
      void runLifecycle(async () => {
        saveDhtNodes();
        if (!dhtSuspended && typeof dht.suspend === "function") {
          dhtSuspended = true;
          await dht.suspend();
          for (const state of tunnels.values()) {
            emitEvent(EVT_TUNNEL_STATUS, state.tunnelId, {
              status: "suspended",
              clientPublicKey: clientKeypair.publicKeyB64Url,
            });
          }
        }
      });
      return;
    }
    if (op === OP_RESUME) {
      void runLifecycle(async () => {
        if (dhtSuspended && typeof dht.resume === "function") {
          dhtSuspended = false;
          await dht.resume();
        } else if (typeof dht.refresh === "function") {
          try {
            dht.refresh();
          } catch {
            // Ignore refresh errors.
          }
        }
      });
      return;
    }
    if (op === OP_NETWORK_CHANGED) {
      void runLifecycle(async () => {
        saveDhtNodes();
        if (
          typeof dht.suspend === "function" &&
          typeof dht.resume === "function"
        ) {
          if (!dhtSuspended) {
            dhtSuspended = true;
            await dht.suspend();
          }
          dhtSuspended = false;
          await dht.resume();
        } else if (typeof dht.refresh === "function") {
          try {
            dht.refresh();
          } catch {
            // Ignore refresh errors.
          }
        }
      });
      return;
    }
    if (op === OP_START_TUNNEL) {
      handleStartTunnel(tunnelId, payload);
      return;
    }
    if (op === OP_STOP_TUNNEL) {
      if (pendingStarts.has(tunnelId)) {
        cancelledStarts.add(tunnelId);
      }
      const existing = tunnels.get(tunnelId);
      if (existing) {
        closeTunnelState(existing, "stopped", true);
      }
    }
  }

  const pushIpc = createIpcFrameDecoder(b4a, dispatchCommand);
  const onIpcData = (chunk) => {
    pushIpc(chunk);
  };
  ipc.on("data", onIpcData);

  return {
    clientPublicKey: clientKeypair.publicKeyB64Url,
    async destroy() {
      if (engineDestroyed) return;
      engineDestroyed = true;
      if (typeof ipc.off === "function") {
        ipc.off("data", onIpcData);
      } else if (typeof ipc.removeListener === "function") {
        ipc.removeListener("data", onIpcData);
      }
      for (const state of Array.from(tunnels.values())) {
        closeTunnelState(state, "engine_destroyed", false);
      }
      tunnels.clear();
      await lifecycleChain.catch(() => {});
      await dht.destroy().catch(() => {});
    },
  };
}

module.exports = {
  IPC_HEADER_BYTES,
  OP_WARMUP,
  OP_START_TUNNEL,
  OP_STOP_TUNNEL,
  OP_SUSPEND,
  OP_RESUME,
  OP_NETWORK_CHANGED,
  OP_SET_RELAY_THROUGH,
  EVT_TUNNEL_READY,
  EVT_TUNNEL_STATUS,
  EVT_TUNNEL_ERROR,
  EVT_WORKLET_READY,
  encodeIpcFrame,
  createIpcFrameDecoder,
  createWorkletEngine,
};

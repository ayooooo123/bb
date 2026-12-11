"use strict";

const IPC_HEADER_BYTES = 9;
const MAX_IPC_PAYLOAD_BYTES = 256 * 1024;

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
const EVT_WORKLET_FATAL = 0x15;

const CTRL_PROTOCOL = "bb/p2p-ctrl/v1";
const TCP_MUX_PROTOCOL = "bb/p2p-tcp/v1";
const PROTOCOL_VERSION = 1;
const LOOPBACK_IPV4_HOST = "127.0.0.1";

const LOOPBACK_TOKEN_HEADER = "x-bb-p2p-token";
const LOOPBACK_TOKEN_COOKIE = "__bb_p2p_token";
const LOOPBACK_TOKEN_QUERY = "__bb_p2p_token";
const MAX_HTTP_HEAD_BYTES = 32 * 1024;
const HTTP_HEAD_TIMEOUT_MS = 5_000;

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
const RECONNECT_BACKOFF_MS = [250, 500, 1000, 2000, 5000];

const CANONICAL_B64URL_32B_RE = /^[A-Za-z0-9_-]{43}$/;
const HEX_32B_RE = /^[0-9a-fA-F]{64}$/;
const REJECT_CLOSE_TIMEOUT_MS = 250;

const ALLOWED_PEER_AUTH_ERROR_CODES = new Set([
  "invalid_token",
  "unauthorized",
  "pairing_disabled",
  "rate_limited",
  "auth_failed",
  "device_revoked",
  "protocol_mismatch",
]);

const PUBLIC_ERROR_MESSAGES = {
  worklet_uncaught_exception: "P2P worklet encountered an unexpected error.",
  worklet_unhandled_rejection: "P2P worklet encountered an unhandled error.",
  worklet_startup_failed: "P2P worklet failed to start.",
  worklet_fatal: "P2P worklet terminated unexpectedly.",
  invalid_payload: "Invalid P2P tunnel request.",
  invalid_server_key: "Invalid P2P server key.",
  timeout: "Timed out opening P2P tunnel.",
  dht_error: "P2P network initialization failed.",
  stream_error: "P2P peer connection failed.",
  connection_closed: "P2P connection closed.",
  wire_fault: "P2P protocol error.",
  auth_send_failed: "Failed to send P2P authentication request.",
  ctrl_closed: "P2P control channel closed.",
  ctrl_destroyed: "P2P control channel closed.",
  ctrl_unavailable: "P2P control channel unavailable.",
  invalid_auth_response: "Invalid authentication response from peer.",
  invalid_token: "P2P pairing code is invalid or expired.",
  unauthorized: "This device is not authorized by the P2P host.",
  pairing_disabled: "P2P pairing is not currently active on the host.",
  rate_limited: "Too many P2P pairing attempts; try again later.",
  device_revoked: "This device has been revoked by the P2P host.",
  protocol_mismatch: "Incompatible P2P protocol version.",
  auth_failed: "Peer authentication rejected.",
  tcp_mux_closed: "P2P tunnel stream closed.",
  tcp_mux_error: "P2P tunnel stream error.",
  loopback_bind_failed: "Failed to start local P2P loopback listener.",
  pong_send_failed: "P2P keepalive failed.",
  network_changed: "Network changed.",
  replaced: "Tunnel replaced.",
  stopped: "Tunnel stopped.",
  engine_destroyed: "P2P worklet stopped.",
};

function publicErrorMessage(code) {
  if (typeof code === "string" && code in PUBLIC_ERROR_MESSAGES) {
    return PUBLIC_ERROR_MESSAGES[code];
  }
  return "P2P tunnel error.";
}

function normalizePeerAuthErrorCode(rawCode) {
  if (
    typeof rawCode === "string" &&
    ALLOWED_PEER_AUTH_ERROR_CODES.has(rawCode)
  ) {
    return rawCode;
  }
  return "auth_failed";
}

function peerCookiePrefixFromHex(peerHex) {
  return `bb_p2p_${peerHex.toLowerCase().slice(0, 16)}_`;
}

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

function constantTimeEqualStrings(b4a, a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = b4a.from(a, "utf8");
  const bufB = b4a.from(b, "utf8");
  if (bufA.byteLength === 0 || bufA.byteLength !== bufB.byteLength) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < bufA.byteLength; i += 1) {
    diff |= bufA[i] ^ bufB[i];
  }
  return diff === 0;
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
  if (body.byteLength > MAX_IPC_PAYLOAD_BYTES) {
    throw new Error(
      `IPC payload length ${body.byteLength} exceeds ${MAX_IPC_PAYLOAD_BYTES}`,
    );
  }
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

function pauseSocket(socket) {
  if (!socket || socket.destroyed) return;
  try {
    if (typeof socket.pause === "function") {
      socket.pause();
    }
    if (socket._socket && typeof socket._socket.pause === "function") {
      socket._socket.pause();
    }
  } catch {
    void 0;
  }
}

function resumeSocket(socket) {
  if (!socket || socket.destroyed) return;
  try {
    if (typeof socket.resume === "function") {
      socket.resume();
    }
    if (socket._socket && typeof socket._socket.resume === "function") {
      socket._socket.resume();
    }
  } catch {
    void 0;
  }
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
        void 0;
      }
      if (typeof this._onWireFault === "function") {
        this._onWireFault(normalized);
      }
    }

    _warn(error) {
      try {
        this.stream.emit("warning", toNonFatalWireError(error));
      } catch {
        void 0;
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

function stripTokenFromTarget(rawTarget) {
  const qIndex = rawTarget.indexOf("?");
  if (qIndex < 0) {
    return { target: rawTarget, queryToken: null };
  }
  const pathname = rawTarget.slice(0, qIndex);
  const rawQuery = rawTarget.slice(qIndex + 1);
  const parts = rawQuery.split("&");
  const kept = [];
  let queryToken = null;
  for (const part of parts) {
    if (part.length === 0) continue;
    const eqIndex = part.indexOf("=");
    const rawKey = eqIndex >= 0 ? part.slice(0, eqIndex) : part;
    const rawVal = eqIndex >= 0 ? part.slice(eqIndex + 1) : "";
    let decodedKey = rawKey;
    try {
      decodedKey = decodeURIComponent(rawKey);
    } catch {
      decodedKey = rawKey;
    }
    if (decodedKey === LOOPBACK_TOKEN_QUERY) {
      try {
        queryToken = decodeURIComponent(rawVal);
      } catch {
        queryToken = rawVal;
      }
      continue;
    }
    kept.push(part);
  }
  const rebuilt = kept.length > 0 ? `${pathname}?${kept.join("&")}` : pathname;
  return { target: rebuilt, queryToken };
}

function sanitizeCookieHeader(rawCookieValue, cookiePrefix) {
  const pairs = rawCookieValue.split(";");
  const kept = [];
  let cookieToken = null;
  for (const rawPair of pairs) {
    const trimmed = rawPair.trim();
    if (trimmed.length === 0) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const name = trimmed.slice(0, eqIndex).trim();
    const value = trimmed.slice(eqIndex + 1).trim();
    if (name === LOOPBACK_TOKEN_COOKIE) {
      cookieToken = value;
      continue;
    }
    if (
      typeof cookiePrefix === "string" &&
      cookiePrefix.length > 0 &&
      name.startsWith(cookiePrefix) &&
      name.length > cookiePrefix.length
    ) {
      kept.push(`${name.slice(cookiePrefix.length)}=${value}`);
    }
  }
  return {
    cookieHeader: kept.length > 0 ? kept.join("; ") : null,
    cookieToken,
  };
}

function hasConnectionUpgradeToken(connectionValue) {
  return connectionValue
    .split(",")
    .some((token) => token.trim().toLowerCase() === "upgrade");
}

function inspectAndRewriteHttpHead(
  b4a,
  headBytes,
  expectedToken,
  cookiePrefix,
) {
  const headText = b4a.toString(headBytes, "latin1");
  const lines = headText.split("\r\n");
  if (lines.length === 0) return null;

  const requestLine = lines[0];
  const space1 = requestLine.indexOf(" ");
  const space2 = space1 > 0 ? requestLine.indexOf(" ", space1 + 1) : -1;
  if (space1 <= 0 || space2 <= space1 + 1) return null;

  const method = requestLine.slice(0, space1);
  const rawTarget = requestLine.slice(space1 + 1, space2);
  const httpVersion = requestLine.slice(space2 + 1);
  if (!/^[A-Z]+$/.test(method) || !httpVersion.startsWith("HTTP/1.")) {
    return null;
  }

  const { target, queryToken } = stripTokenFromTarget(rawTarget);
  let headerToken = null;
  let cookieToken = null;
  let hasUpgradeHeader = false;
  let hasConnectionUpgrade = false;
  const parsedHeaders = [];

  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.length === 0) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) return null;
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    const lower = name.toLowerCase();
    if (lower === LOOPBACK_TOKEN_HEADER) {
      headerToken = value;
      continue;
    }
    if (lower === "cookie") {
      const sanitized = sanitizeCookieHeader(value, cookiePrefix);
      if (sanitized.cookieToken !== null) {
        cookieToken = sanitized.cookieToken;
      }
      if (sanitized.cookieHeader !== null) {
        parsedHeaders.push({
          name: "Cookie",
          lower: "cookie",
          value: sanitized.cookieHeader,
        });
      }
      continue;
    }
    if (lower === "upgrade" && value.length > 0) {
      hasUpgradeHeader = true;
    }
    if (lower === "connection" && hasConnectionUpgradeToken(value)) {
      hasConnectionUpgrade = true;
    }
    parsedHeaders.push({ name, lower, value });
  }

  const admitted =
    (headerToken !== null &&
      constantTimeEqualStrings(b4a, headerToken, expectedToken)) ||
    (cookieToken !== null &&
      constantTimeEqualStrings(b4a, cookieToken, expectedToken)) ||
    (queryToken !== null &&
      constantTimeEqualStrings(b4a, queryToken, expectedToken));

  if (!admitted) {
    return null;
  }

  const isUpgrade = hasUpgradeHeader && hasConnectionUpgrade;
  const rewrittenLines = [`${method} ${target} ${httpVersion}`];
  for (const header of parsedHeaders) {
    if (
      !isUpgrade &&
      (header.lower === "connection" ||
        header.lower === "proxy-connection" ||
        header.lower === "keep-alive")
    ) {
      continue;
    }
    rewrittenLines.push(`${header.name}: ${header.value}`);
  }
  if (!isUpgrade) {
    rewrittenLines.push("Connection: close");
  }

  return {
    headBytes: b4a.from(`${rewrittenLines.join("\r\n")}\r\n\r\n`, "latin1"),
    isUpgrade,
  };
}

function rewriteSetCookieValue(rawValue, cookiePrefix) {
  if (typeof cookiePrefix !== "string" || cookiePrefix.length === 0) {
    return rawValue;
  }
  const eqIndex = rawValue.indexOf("=");
  if (eqIndex <= 0) {
    return rawValue;
  }
  const name = rawValue.slice(0, eqIndex).trim();
  const rest = rawValue.slice(eqIndex + 1);
  if (name.length === 0 || name.startsWith(cookiePrefix)) {
    return rawValue;
  }
  return `${cookiePrefix}${name}=${rest}`;
}

function rewriteHttpResponseHead(b4a, headBytes, cookiePrefix, isUpgrade) {
  const headText = b4a.toString(headBytes, "latin1");
  const lines = headText.split("\r\n");
  if (lines.length === 0) {
    return {
      headBytes: b4a.concat([headBytes, b4a.from("\r\n\r\n", "latin1")]),
      isInterim: false,
      isSwitchingProtocols: false,
    };
  }

  const statusLine = lines[0];
  const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})(?:\s|$)/.exec(statusLine);
  const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
  const isInterim = statusCode >= 100 && statusCode < 200 && statusCode !== 101;
  const isSwitchingProtocols = statusCode === 101 && Boolean(isUpgrade);
  const forceClose = !isInterim && !isSwitchingProtocols;

  const rewrittenLines = [statusLine];
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.length === 0) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) {
      rewrittenLines.push(line);
      continue;
    }
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    const lower = name.toLowerCase();
    if (lower === "set-cookie") {
      rewrittenLines.push(
        `Set-Cookie: ${rewriteSetCookieValue(value, cookiePrefix)}`,
      );
      continue;
    }
    if (forceClose && (lower === "connection" || lower === "keep-alive")) {
      continue;
    }
    rewrittenLines.push(`${name}: ${value}`);
  }
  if (forceClose) {
    rewrittenLines.push("Connection: close");
  }

  return {
    headBytes: b4a.from(`${rewrittenLines.join("\r\n")}\r\n\r\n`, "latin1"),
    isInterim,
    isSwitchingProtocols,
  };
}

function findHttpHeadEnd(buf) {
  for (let i = 0; i + 3 < buf.byteLength; i += 1) {
    if (
      buf[i] === 0x0d &&
      buf[i + 1] === 0x0a &&
      buf[i + 2] === 0x0d &&
      buf[i + 3] === 0x0a
    ) {
      return i;
    }
  }
  return -1;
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
    let total = 0;
    if (typeof socket.writableLength === "number") {
      total = socket.writableLength;
    }
    if (
      socket._writableState &&
      typeof socket._writableState.buffered === "number" &&
      socket._writableState.buffered > total
    ) {
      total = socket._writableState.buffered;
    }
    if (socket._socket) {
      total += getSocketWritableLength(socket._socket);
    }
    return total;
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
        void 0;
      }
    }
    try {
      socket.destroy();
    } catch {
      void 0;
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
        void 0;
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
        void 0;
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
        resumeSocket(entry.socket);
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
      pauseSocket(entry.socket);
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
        void 0;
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
        void 0;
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
        void 0;
      }
    }
    maybeResumeInboundTransport();
  }

  const openMsg = channel.addMessage({
    encoding: wire.safeUintCodec,
    onmessage: (streamId) => {
      if (streams.has(streamId)) {
        cleanupStream(streamId, true);
        handleChannelClosed();
        return;
      }
      safeSend(() => resetMsg.send({ streamId, code: 1 }));
    },
  });

  function writeToLocalSocket(entry, bytes) {
    if (entry.closed || !bytes || bytes.byteLength === 0) return true;
    if (entry.socket.destroyed || entry.socket.writable === false) {
      cleanupStream(entry.streamId, true);
      return false;
    }
    const projectedStreamBytes =
      getSocketWritableLength(entry.socket) + bytes.byteLength;
    const projectedTotalBytes = totalInboundWritableBytes() + bytes.byteLength;
    if (
      projectedStreamBytes > maxStreamWritableBytes ||
      projectedTotalBytes > maxTotalWritableBytes
    ) {
      cleanupStream(entry.streamId, true);
      return false;
    }
    const ok = entry.socket.write(bytes, () => {
      maybeResumeInboundTransport();
    });
    if (!ok && !entry.localWritePaused) {
      entry.localWritePaused = true;
      safeSend(() => pauseMsg.send(entry.streamId));
      entry.socket.once("drain", () => {
        if (entry.closed || closed) return;
        entry.localWritePaused = false;
        safeSend(() => resumeMsg.send(entry.streamId));
        maybeResumeInboundTransport();
      });
    }
    maybePauseInboundTransport();
    return true;
  }

  const dataMsg = channel.addMessage({
    encoding: wire.createTcpDataFrameCodec(MAX_TCP_FRAME_BYTES),
    onmessage: (frame) => {
      const entry = streams.get(frame.streamId);
      if (!entry || entry.closed || entry.remoteEnded) return;
      if (entry.cookiePrefix && !entry.responseHeadDone) {
        const incoming = b4a.from(frame.chunk);
        entry.responseHeadBuf =
          entry.responseHeadBuf && entry.responseHeadBuf.byteLength > 0
            ? b4a.concat([entry.responseHeadBuf, incoming])
            : incoming;
        if (
          entry.responseHeadBuf.byteLength >= 7 &&
          b4a.toString(entry.responseHeadBuf.subarray(0, 7), "latin1") !==
            "HTTP/1."
        ) {
          const passthrough = entry.responseHeadBuf;
          entry.responseHeadBuf = null;
          entry.responseHeadDone = true;
          writeToLocalSocket(entry, passthrough);
          return;
        }
        while (!entry.responseHeadDone && entry.responseHeadBuf) {
          const headEnd = findHttpHeadEnd(entry.responseHeadBuf);
          if (headEnd < 0) {
            if (entry.responseHeadBuf.byteLength > MAX_HTTP_HEAD_BYTES) {
              cleanupStream(frame.streamId, true);
            }
            return;
          }
          if (headEnd > MAX_HTTP_HEAD_BYTES) {
            cleanupStream(frame.streamId, true);
            return;
          }
          const rawHead = entry.responseHeadBuf.subarray(0, headEnd);
          const remaining = entry.responseHeadBuf.subarray(headEnd + 4);
          const rewritten = rewriteHttpResponseHead(
            b4a,
            rawHead,
            entry.cookiePrefix,
            entry.isUpgrade,
          );
          if (!writeToLocalSocket(entry, rewritten.headBytes)) {
            return;
          }
          if (rewritten.isSwitchingProtocols) {
            entry.upgraded = true;
          }
          entry.responseHeadBuf = remaining;
          if (!rewritten.isInterim) {
            entry.responseHeadDone = true;
            const trailing = entry.responseHeadBuf;
            entry.responseHeadBuf = null;
            if (trailing.byteLength > 0) {
              writeToLocalSocket(entry, trailing);
            }
          }
        }
        return;
      }
      writeToLocalSocket(entry, frame.chunk);
    },
  });

  const endMsg = channel.addMessage({
    encoding: wire.safeUintCodec,
    onmessage: (streamId) => {
      const entry = streams.get(streamId);
      if (!entry || entry.closed || entry.remoteEnded) return;
      entry.remoteEnded = true;
      if (
        entry.responseHeadBuf &&
        entry.responseHeadBuf.byteLength > 0 &&
        !entry.responseHeadDone
      ) {
        const pending = entry.responseHeadBuf;
        entry.responseHeadBuf = null;
        entry.responseHeadDone = true;
        writeToLocalSocket(entry, pending);
      }
      if (!entry.upgraded) {
        entry.outboundStopped = true;
        pauseSocket(entry.socket);
      }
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
      pauseSocket(entry.socket);
    },
  });

  const resumeMsg = channel.addMessage({
    encoding: wire.safeUintCodec,
    onmessage: (streamId) => {
      const entry = streams.get(streamId);
      if (!entry || entry.closed) return;
      entry.remotePaused = false;
      if (!transportPaused) {
        resumeSocket(entry.socket);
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
    get isOpened() {
      return opened && !closed;
    },
    open() {
      if (closed) return;
      channel.open(PROTOCOL_VERSION);
    },
    whenOpen() {
      return openPromise;
    },
    attachOutboundSocket(socket, initialBytes, streamOptions) {
      socket.on("error", () => {});
      if (!opened || closed || streams.size >= maxConcurrentStreams) {
        abortSocket(socket);
        return null;
      }
      const streamId = nextStreamId;
      nextStreamId += 1;
      const cookiePrefix =
        streamOptions && typeof streamOptions.cookiePrefix === "string"
          ? streamOptions.cookiePrefix
          : null;
      const isUpgrade = Boolean(streamOptions && streamOptions.isUpgrade);
      const entry = {
        streamId,
        socket,
        cookiePrefix,
        isUpgrade,
        upgraded: false,
        outboundStopped: false,
        responseHeadDone: cookiePrefix === null,
        responseHeadBuf: null,
        localEnded: false,
        remoteEnded: false,
        localFinished: false,
        localWritePaused: false,
        remotePaused: false,
        closed: false,
      };
      streams.set(streamId, entry);

      socket.on("data", (chunk) => {
        if (entry.closed || entry.outboundStopped || closed) return;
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

      safeSend(() => openMsg.send(streamId));
      if (initialBytes && initialBytes.byteLength > 0 && !entry.closed) {
        const bytes = new Uint8Array(
          initialBytes.buffer,
          initialBytes.byteOffset,
          initialBytes.byteLength,
        );
        sendChunkedData(streamId, bytes);
        checkTransportBackpressure();
      }
      if (transportPaused) {
        pauseSocket(socket);
      } else {
        resumeSocket(socket);
      }
      return streamId;
    },
    close() {
      if (closed) return;
      handleChannelClosed();
      try {
        channel.close();
      } catch {
        void 0;
      }
    },
  };
}

function createWorkletEngine(options) {
  const {
    ipc,
    storageDir = null,
    allowEphemeral = false,
    deps,
    bootstrap,
    dhtHost,
    onDialAttempt,
  } = options;
  const connectTimeoutMs =
    options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const { fs, path, net, crypto, b4a, c, HyperDHT, Protomux } = deps;

  const wire = createWirePrimitives(b4a, c, Protomux);

  const normalizedStorageDir =
    typeof storageDir === "string" && storageDir.trim().length > 0
      ? storageDir.trim()
      : null;

  if (normalizedStorageDir === null && !allowEphemeral) {
    throw new Error("storageDir is required for persistent P2P identity");
  }

  const keypairPath = normalizedStorageDir
    ? path.join(normalizedStorageDir, "bb-p2p-client-keypair.json")
    : null;
  const dhtCachePath = normalizedStorageDir
    ? path.join(normalizedStorageDir, "bb-p2p-dht-nodes.json")
    : null;
  const peerRelaysPath = normalizedStorageDir
    ? path.join(normalizedStorageDir, "bb-p2p-peer-relays.json")
    : null;

  function randomHexSuffix() {
    const bytes =
      crypto && typeof crypto.randomBytes === "function"
        ? b4a.from(crypto.randomBytes(6))
        : b4a.from(HyperDHT.keyPair().publicKey.subarray(0, 6));
    return b4a.toString(bytes, "hex");
  }

  function readJsonFileSafe(filePath) {
    if (!filePath) return null;
    try {
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch {
      return null;
    }
  }

  function writeJsonFileAtomic(filePath, value, mode, strict) {
    if (!filePath) return;
    const writeImpl = () => {
      const dir = path.dirname(filePath);
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${filePath}.${Date.now()}.${randomHexSuffix()}.tmp`;
      const content = `${JSON.stringify(value)}\n`;
      const writeOpts =
        mode !== undefined
          ? { encoding: "utf8", mode, flag: "wx" }
          : { encoding: "utf8", flag: "wx" };
      fs.writeFileSync(tmp, content, writeOpts);
      if (mode !== undefined && typeof fs.chmodSync === "function") {
        fs.chmodSync(tmp, mode);
      }
      fs.renameSync(tmp, filePath);
    };
    if (strict) {
      writeImpl();
      return;
    }
    try {
      writeImpl();
    } catch {
      void 0;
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

    fs.mkdirSync(normalizedStorageDir, { recursive: true });

    let raw = null;
    try {
      raw = fs.readFileSync(keypairPath, "utf8");
    } catch (error) {
      if (!error || error.code !== "ENOENT") {
        throw new Error(
          "Refusing to regenerate client P2P keypair after read error",
        );
      }
    }

    if (raw !== null) {
      if (
        typeof fs.statSync === "function" &&
        typeof fs.chmodSync === "function"
      ) {
        const stat = fs.statSync(keypairPath);
        if (
          stat &&
          typeof stat.mode === "number" &&
          (stat.mode & 0o077) !== 0
        ) {
          fs.chmodSync(keypairPath, 0o600);
        }
      }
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
    writeJsonFileAtomic(
      keypairPath,
      {
        v: 1,
        seedB64Url: encodeBase64Url(b4a, seed),
        publicKeyB64Url: encodeBase64Url(b4a, derived.publicKey),
      },
      0o600,
      true,
    );
    return {
      publicKey: Uint8Array.from(derived.publicKey),
      secretKey: Uint8Array.from(derived.secretKey),
      publicKeyB64Url: encodeBase64Url(b4a, derived.publicKey),
    };
  }

  function mintLoopbackToken() {
    const bytes =
      crypto && typeof crypto.randomBytes === "function"
        ? b4a.from(crypto.randomBytes(32))
        : b4a.from(HyperDHT.keyPair().publicKey);
    return encodeBase64Url(b4a, bytes);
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
  let desiredSuspended = false;
  let suspendEpoch = 0;
  let engineDestroyed = false;
  let lifecycleChain = Promise.resolve();
  let nextDialId = 1;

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

  function emitEvent(op, tunnelId, data) {
    if (engineDestroyed) return;
    try {
      const payload = b4a.from(JSON.stringify(data), "utf8");
      ipc.write(encodeIpcFrame(b4a, op, tunnelId, payload));
    } catch {
      void 0;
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
        writeJsonFileAtomic(dhtCachePath, { v: 1, nodes }, undefined, false);
      }
    } catch {
      void 0;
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
    writeJsonFileAtomic(peerRelaysPath, { v: 1, peers }, undefined, false);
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

  function listenLoopback(server, requestedPort) {
    return new Promise((resolve, reject) => {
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
            reject(
              fallbackErr instanceof Error
                ? fallbackErr
                : new Error(String(fallbackErr)),
            );
            return;
          }
        }
        settled = true;
        cleanup();
        reject(error instanceof Error ? error : new Error(String(error)));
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
          reject(new Error("Loopback TCP server failed to resolve bound port"));
          return;
        }
        resolve(boundPort);
      };

      server.on("error", onListenError);
      server.on("listening", onListening);
      try {
        server.listen(requestedPort, LOOPBACK_IPV4_HOST);
      } catch (error) {
        onListenError(error);
      }
    });
  }

  function rejectLocalSocket(socket, statusCode, body) {
    if (!socket || socket.destroyed) return;
    const text = `${body}`;
    const statusText = statusCode === 403 ? "Forbidden" : "Service Unavailable";
    const response = `HTTP/1.1 ${statusCode} ${statusText}\r\nContent-Type: text/plain\r\nContent-Length: ${b4a.byteLength(text, "utf8")}\r\nConnection: close\r\n\r\n${text}`;
    const fallbackTimer = setTimeout(() => {
      if (!socket.destroyed) {
        try {
          socket.destroy();
        } catch {
          void 0;
        }
      }
    }, REJECT_CLOSE_TIMEOUT_MS);
    if (typeof fallbackTimer.unref === "function") {
      fallbackTimer.unref();
    }
    const clearFallback = () => {
      clearTimeout(fallbackTimer);
    };
    socket.once("close", clearFallback);
    try {
      resumeSocket(socket);
      socket.end(response);
    } catch {
      clearFallback();
      try {
        socket.destroy();
      } catch {
        void 0;
      }
    }
  }

  function handleIncomingLocalSocket(state, socket) {
    socket.on("error", () => {});
    if (state.stopped || engineDestroyed) {
      try {
        socket.destroy();
      } catch {
        void 0;
      }
      return;
    }
    state.localSockets.add(socket);
    socket.once("close", () => {
      state.localSockets.delete(socket);
    });

    let headBuf = b4a.alloc(0);
    let settled = false;

    const cleanupHeadListeners = () => {
      clearTimeout(headTimer);
      if (typeof socket.off === "function") {
        socket.off("data", onHeadData);
        socket.off("end", onHeadClose);
        socket.off("close", onHeadClose);
      } else if (typeof socket.removeListener === "function") {
        socket.removeListener("data", onHeadData);
        socket.removeListener("end", onHeadClose);
        socket.removeListener("close", onHeadClose);
      }
    };

    const onHeadClose = () => {
      if (settled) return;
      settled = true;
      cleanupHeadListeners();
    };

    const headTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanupHeadListeners();
      rejectLocalSocket(socket, 403, "Forbidden");
    }, HTTP_HEAD_TIMEOUT_MS);
    if (typeof headTimer.unref === "function") {
      headTimer.unref();
    }

    const onHeadData = (chunk) => {
      if (settled) return;
      const incoming =
        typeof chunk === "string" ? b4a.from(chunk, "latin1") : b4a.from(chunk);
      headBuf =
        headBuf.byteLength > 0 ? b4a.concat([headBuf, incoming]) : incoming;
      const headEnd = findHttpHeadEnd(headBuf);
      if (headEnd < 0) {
        if (headBuf.byteLength > MAX_HTTP_HEAD_BYTES) {
          settled = true;
          cleanupHeadListeners();
          rejectLocalSocket(socket, 403, "Forbidden");
        }
        return;
      }
      if (headEnd > MAX_HTTP_HEAD_BYTES) {
        settled = true;
        cleanupHeadListeners();
        rejectLocalSocket(socket, 403, "Forbidden");
        return;
      }

      settled = true;
      cleanupHeadListeners();
      pauseSocket(socket);

      const headBytes = headBuf.subarray(0, headEnd);
      const trailingBytes = headBuf.subarray(headEnd + 4);
      const rewritten = inspectAndRewriteHttpHead(
        b4a,
        headBytes,
        state.loopbackToken,
        state.cookiePrefix,
      );
      if (rewritten === null) {
        rejectLocalSocket(socket, 403, "Forbidden");
        return;
      }
      if (state.stopped || !state.tcpMux || !state.tcpMux.isOpened) {
        rejectLocalSocket(socket, 503, "Service Unavailable");
        return;
      }
      const initialForwardBytes =
        trailingBytes.byteLength > 0
          ? b4a.concat([rewritten.headBytes, trailingBytes])
          : rewritten.headBytes;
      state.tcpMux.attachOutboundSocket(socket, initialForwardBytes, {
        cookiePrefix: state.cookiePrefix,
        isUpgrade: rewritten.isUpgrade,
      });
    };

    socket.on("data", onHeadData);
    socket.once("end", onHeadClose);
    socket.once("close", onHeadClose);
  }

  function clearTunnelTimers(state) {
    if (state.connectTimer !== null) {
      clearTimeout(state.connectTimer);
      state.connectTimer = null;
    }
    if (state.reconnectTimer !== null) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
  }

  function detachRemoteTransport(state) {
    state.activeDialId = 0;
    if (state.connectTimer !== null) {
      clearTimeout(state.connectTimer);
      state.connectTimer = null;
    }
    const tcpMux = state.tcpMux;
    const ctrlChannel = state.ctrlChannel;
    const conn = state.conn;
    state.tcpMux = null;
    state.ctrlChannel = null;
    state.conn = null;
    if (tcpMux) {
      try {
        tcpMux.close();
      } catch {
        void 0;
      }
    }
    if (ctrlChannel) {
      try {
        ctrlChannel.close();
      } catch {
        void 0;
      }
    }
    if (conn) {
      try {
        conn.destroy();
      } catch {
        void 0;
      }
    }
  }

  function stopTunnelState(state, reason, emitCloseEvent) {
    if (state.stopped) return;
    state.stopped = true;
    tunnels.delete(state.tunnelId);
    clearTunnelTimers(state);
    detachRemoteTransport(state);
    for (const socket of Array.from(state.localSockets)) {
      try {
        socket.destroy();
      } catch {
        void 0;
      }
    }
    state.localSockets.clear();
    state.localServerPromise = null;
    if (state.localServer) {
      const srv = state.localServer;
      state.localServer = null;
      state.boundPort = 0;
      try {
        srv.close(() => {});
      } catch {
        void 0;
      }
    }
    if (emitCloseEvent) {
      emitEvent(EVT_TUNNEL_STATUS, state.tunnelId, {
        status: "closed",
        ...(reason ? { reason } : {}),
        clientPublicKey: clientKeypair.publicKeyB64Url,
      });
    }
  }

  function scheduleTunnelReconnect(state, reasonCode) {
    if (
      state.stopped ||
      engineDestroyed ||
      dhtSuspended ||
      desiredSuspended ||
      !state.authenticatedOnce ||
      state.reconnectTimer !== null
    ) {
      return;
    }
    const attemptIndex = Math.min(
      state.reconnectAttempts,
      RECONNECT_BACKOFF_MS.length - 1,
    );
    const delayMs = RECONNECT_BACKOFF_MS[attemptIndex];
    state.reconnectAttempts += 1;
    emitEvent(EVT_TUNNEL_STATUS, state.tunnelId, {
      status: "reconnecting",
      ...(state.boundPort > 0 ? { port: state.boundPort } : {}),
      ...(reasonCode ? { reason: publicErrorMessage(reasonCode) } : {}),
      clientPublicKey: clientKeypair.publicKeyB64Url,
    });
    state.reconnectTimer = setTimeout(() => {
      state.reconnectTimer = null;
      if (
        state.stopped ||
        engineDestroyed ||
        dhtSuspended ||
        desiredSuspended
      ) {
        return;
      }
      void runLifecycle(() => dialTunnel(state, { force: true }));
    }, delayMs);
    if (typeof state.reconnectTimer.unref === "function") {
      state.reconnectTimer.unref();
    }
  }

  function ensureLoopbackServer(state) {
    if (state.stopped || engineDestroyed) {
      return Promise.reject(new Error("Tunnel stopped"));
    }
    if (state.localServer !== null && state.boundPort > 0) {
      return Promise.resolve(state.boundPort);
    }
    if (state.localServerPromise !== null) {
      return state.localServerPromise;
    }
    const server = net.createServer({ allowHalfOpen: true }, (socket) => {
      handleIncomingLocalSocket(state, socket);
    });
    const bindPromise = listenLoopback(server, state.requestedPort)
      .then((boundPort) => {
        if (
          state.stopped ||
          engineDestroyed ||
          !Number.isInteger(boundPort) ||
          boundPort <= 0
        ) {
          try {
            server.close(() => {});
          } catch {
            void 0;
          }
          throw new Error("Loopback bind invalidated");
        }
        state.localServer = server;
        state.boundPort = boundPort;
        return boundPort;
      })
      .catch((error) => {
        try {
          server.close(() => {});
        } catch {
          void 0;
        }
        throw error;
      })
      .finally(() => {
        if (state.localServerPromise === bindPromise) {
          state.localServerPromise = null;
        }
      });
    state.localServerPromise = bindPromise;
    return bindPromise;
  }

  async function dialTunnel(state, options = {}) {
    const force = options.force === true;
    if (state.stopped || engineDestroyed || dhtSuspended || desiredSuspended) {
      return;
    }
    if (
      !force &&
      (state.activeDialId !== 0 || (state.tcpMux && state.tcpMux.isOpened))
    ) {
      return;
    }

    if (typeof onDialAttempt === "function") {
      onDialAttempt(state.tunnelId);
    }

    detachRemoteTransport(state);
    if (state.reconnectTimer !== null) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }

    const dialId = nextDialId;
    nextDialId += 1;
    state.activeDialId = dialId;
    if (state.deferredEmitted) {
      state.deferredEmitted = false;
      emitEvent(EVT_TUNNEL_STATUS, state.tunnelId, {
        status: "connecting",
        clientPublicKey: clientKeypair.publicKeyB64Url,
      });
    }

    const isStale = () =>
      state.stopped ||
      engineDestroyed ||
      dhtSuspended ||
      desiredSuspended ||
      state.activeDialId !== dialId;

    const failOrReconnect = (code, allowReconnect) => {
      if (isStale()) return;
      detachRemoteTransport(state);
      if (
        allowReconnect &&
        state.authenticatedOnce &&
        !dhtSuspended &&
        !desiredSuspended
      ) {
        scheduleTunnelReconnect(state, code);
        return;
      }
      const safeMessage = publicErrorMessage(code);
      emitEvent(EVT_TUNNEL_ERROR, state.tunnelId, {
        status: "error",
        code,
        message: safeMessage,
        fatal: true,
      });
      stopTunnelState(state, safeMessage, true);
    };

    state.connectTimer = setTimeout(() => {
      if (isStale() || (state.tcpMux && state.tcpMux.isOpened)) return;
      failOrReconnect("timeout", state.authenticatedOnce);
    }, connectTimeoutMs);
    if (typeof state.connectTimer.unref === "function") {
      state.connectTimer.unref();
    }

    try {
      await dht.ready();
      if (typeof dht.fullyBootstrapped === "function") {
        await dht.fullyBootstrapped();
      }
    } catch {
      failOrReconnect("dht_error", state.authenticatedOnce);
      return;
    }

    if (isStale()) return;

    const cachedRelays = peerRelays.get(state.peerHex);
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

    const conn = dht.connect(state.serverKeyBytes, connectOpts);
    state.conn = conn;
    conn.on("error", () => {
      if (isStale()) return;
      failOrReconnect("stream_error", state.authenticatedOnce);
    });
    conn.on("close", () => {
      if (isStale()) return;
      if (dhtSuspended || desiredSuspended) {
        detachRemoteTransport(state);
        return;
      }
      failOrReconnect("connection_closed", state.authenticatedOnce);
    });

    const mux = wire.createIsolatedProtomux(conn, () => {
      if (isStale()) return;
      failOrReconnect("wire_fault", state.authenticatedOnce);
    });

    const authStringCodec = wire.createBoundedStringCodec(MAX_CTRL_JSON_BYTES);
    const pingCodec = wire.createBoundedBufferCodec(MAX_PING_BYTES);

    let authSettled = false;
    let pongMsg = null;
    let authRequestMsg = null;

    const ctrlChannel = mux.createChannel({
      protocol: CTRL_PROTOCOL,
      unique: true,
      handshake: wire.safeUintCodec,
      onopen: () => {
        if (isStale()) return;
        saveDhtNodes();
        const secretToSend = state.authenticatedOnce
          ? undefined
          : state.pairingSecret;
        const payload = {
          ...(secretToSend !== undefined ? { secret: secretToSend } : {}),
          ...(state.deviceName !== undefined
            ? { deviceName: state.deviceName }
            : {}),
        };
        try {
          authRequestMsg.send(JSON.stringify(payload));
        } catch {
          failOrReconnect("auth_send_failed", state.authenticatedOnce);
        }
      },
      onclose: () => {
        if (isStale()) return;
        if (dhtSuspended || desiredSuspended) {
          detachRemoteTransport(state);
          return;
        }
        failOrReconnect("ctrl_closed", state.authenticatedOnce);
      },
      ondestroy: () => {
        if (isStale()) return;
        if (dhtSuspended || desiredSuspended) {
          detachRemoteTransport(state);
          return;
        }
        failOrReconnect("ctrl_destroyed", state.authenticatedOnce);
      },
    });

    if (!ctrlChannel) {
      failOrReconnect("ctrl_unavailable", false);
      return;
    }
    state.ctrlChannel = ctrlChannel;

    authRequestMsg = ctrlChannel.addMessage({
      encoding: authStringCodec,
    });

    ctrlChannel.addMessage({
      encoding: authStringCodec,
      onmessage: (raw) => {
        if (isStale() || authSettled) return;
        authSettled = true;
        const response = parseAuthResponse(raw);
        if (!response) {
          failOrReconnect("invalid_auth_response", false);
          return;
        }
        if (!response.ok || !response.deviceId) {
          failOrReconnect(normalizePeerAuthErrorCode(response.code), false);
          return;
        }

        state.authenticatedOnce = true;
        state.pendingStart = false;
        state.pairingSecret = undefined;
        state.deviceId = response.deviceId;
        state.reconnectAttempts = 0;

        let tcpMux;
        try {
          tcpMux = createTcpMultiplexer(wire, b4a, {
            mux,
            stream: conn,
            onClose: () => {
              if (isStale()) return;
              if (dhtSuspended || desiredSuspended) {
                detachRemoteTransport(state);
                return;
              }
              failOrReconnect("tcp_mux_closed", state.authenticatedOnce);
            },
          });
        } catch {
          failOrReconnect("tcp_mux_error", state.authenticatedOnce);
          return;
        }

        state.tcpMux = tcpMux;
        tcpMux.open();
        tcpMux
          .whenOpen()
          .then(async () => {
            if (isStale()) return;
            const boundPort = await ensureLoopbackServer(state);
            if (isStale()) return;
            if (!Number.isInteger(boundPort) || boundPort <= 0) {
              failOrReconnect("loopback_bind_failed", false);
              return;
            }
            if (state.connectTimer !== null) {
              clearTimeout(state.connectTimer);
              state.connectTimer = null;
            }
            emitEvent(EVT_TUNNEL_READY, state.tunnelId, {
              port: boundPort,
              status: "ready",
              clientPublicKey: clientKeypair.publicKeyB64Url,
              deviceId: state.deviceId,
              loopbackToken: state.loopbackToken,
            });
          })
          .catch(() => {
            if (!isStale()) {
              failOrReconnect("loopback_bind_failed", false);
            }
          });
      },
    });

    ctrlChannel.addMessage({
      encoding: pingCodec,
      onmessage: (payload) => {
        if (isStale() || !state.conn || !pongMsg) return;
        if (readP2PStreamBufferedBytes(conn, mux) >= MAX_CTRL_BUFFERED_BYTES) {
          return;
        }
        try {
          pongMsg.send(payload);
        } catch {
          failOrReconnect("pong_send_failed", state.authenticatedOnce);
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
        savePeerRelays(state.peerHex, hints);
      },
    });

    ctrlChannel.open(PROTOCOL_VERSION);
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
        message: publicErrorMessage("invalid_payload"),
        fatal: true,
      });
      return;
    }

    let serverKeyBytes;
    try {
      serverKeyBytes = decodeBase64Url32(b4a, params.serverPublicKey);
    } catch {
      emitEvent(EVT_TUNNEL_ERROR, tunnelId, {
        status: "error",
        code: "invalid_server_key",
        message: publicErrorMessage("invalid_server_key"),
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
      stopTunnelState(existing, publicErrorMessage("replaced"), false);
    }

    const peerHex = b4a.toString(serverKeyBytes, "hex").toLowerCase();
    const state = {
      tunnelId,
      serverPublicKey: params.serverPublicKey,
      serverKeyBytes,
      peerHex,
      cookiePrefix: peerCookiePrefixFromHex(peerHex),
      requestedPort,
      boundPort: 0,
      deviceName,
      pairingSecret,
      loopbackToken: mintLoopbackToken(),
      deviceId: "",
      localServer: null,
      localServerPromise: null,
      localSockets: new Set(),
      conn: null,
      ctrlChannel: null,
      tcpMux: null,
      connectTimer: null,
      reconnectTimer: null,
      reconnectAttempts: 0,
      authenticatedOnce: false,
      pendingStart: true,
      deferredEmitted: desiredSuspended || dhtSuspended,
      stopped: false,
      activeDialId: 0,
    };
    tunnels.set(tunnelId, state);

    emitEvent(EVT_TUNNEL_STATUS, tunnelId, {
      status: state.deferredEmitted ? "suspended" : "connecting",
      clientPublicKey: clientKeypair.publicKeyB64Url,
    });

    const startEpoch = suspendEpoch;
    void runLifecycle(async () => {
      if (state.stopped || engineDestroyed) return;
      if (desiredSuspended || suspendEpoch !== startEpoch) {
        return;
      }
      if (dhtSuspended) {
        dhtSuspended = false;
        if (typeof dht.resume === "function") {
          await dht.resume();
        }
      }
      if (
        state.stopped ||
        engineDestroyed ||
        desiredSuspended ||
        dhtSuspended ||
        suspendEpoch !== startEpoch
      ) {
        return;
      }
      await dialTunnel(state);
    });
  }

  function reconnectActiveTunnels(options = {}) {
    if (desiredSuspended || dhtSuspended || engineDestroyed) return;
    for (const state of Array.from(tunnels.values())) {
      if (!state.stopped && (state.authenticatedOnce || state.pendingStart)) {
        state.reconnectAttempts = 0;
        void dialTunnel(state, options);
      }
    }
  }

  function parseLifecycleSeqPayload(rawPayload) {
    if (!rawPayload || rawPayload.byteLength === 0) return null;
    try {
      const parsed = JSON.parse(b4a.toString(rawPayload, "utf8"));
      if (
        parsed &&
        typeof parsed === "object" &&
        typeof parsed.lifecycleSeq === "number" &&
        Number.isInteger(parsed.lifecycleSeq) &&
        parsed.lifecycleSeq > 0
      ) {
        return parsed.lifecycleSeq;
      }
      return null;
    } catch {
      return null;
    }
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
      const lifecycleSeq = parseLifecycleSeqPayload(payload);
      suspendEpoch += 1;
      desiredSuspended = true;
      for (const state of Array.from(tunnels.values())) {
        if (state.reconnectTimer !== null) {
          clearTimeout(state.reconnectTimer);
          state.reconnectTimer = null;
        }
      }
      void runLifecycle(async () => {
        if (!desiredSuspended || engineDestroyed) return;
        if (!dhtSuspended) {
          saveDhtNodes();
          dhtSuspended = true;
          for (const state of Array.from(tunnels.values())) {
            clearTunnelTimers(state);
            detachRemoteTransport(state);
          }
          if (typeof dht.suspend === "function") {
            await dht.suspend();
          }
          for (const state of Array.from(tunnels.values())) {
            if (state.pendingStart && !state.authenticatedOnce) {
              state.deferredEmitted = true;
            }
            emitEvent(EVT_TUNNEL_STATUS, state.tunnelId, {
              status: "suspended",
              ...(state.boundPort > 0 ? { port: state.boundPort } : {}),
              clientPublicKey: clientKeypair.publicKeyB64Url,
            });
          }
        }
        if (desiredSuspended && !engineDestroyed) {
          emitEvent(EVT_TUNNEL_STATUS, 0, {
            status: "suspended",
            ...(lifecycleSeq !== null ? { lifecycleSeq } : {}),
          });
        }
      });
      return;
    }
    if (op === OP_RESUME) {
      const lifecycleSeq = parseLifecycleSeqPayload(payload);
      desiredSuspended = false;
      void runLifecycle(async () => {
        if (desiredSuspended || engineDestroyed) return;
        if (dhtSuspended) {
          dhtSuspended = false;
          if (typeof dht.resume === "function") {
            await dht.resume();
          }
          reconnectActiveTunnels();
        } else {
          let needsDial = false;
          for (const state of Array.from(tunnels.values())) {
            if (
              !state.stopped &&
              (state.authenticatedOnce || state.pendingStart) &&
              state.activeDialId === 0 &&
              (!state.tcpMux || !state.tcpMux.isOpened)
            ) {
              needsDial = true;
              state.reconnectAttempts = 0;
              void dialTunnel(state);
            }
          }
          if (needsDial && typeof dht.refresh === "function") {
            try {
              dht.refresh();
            } catch {
              void 0;
            }
          }
        }
        if (!desiredSuspended && !engineDestroyed) {
          emitEvent(EVT_TUNNEL_STATUS, 0, {
            status: "active",
            ...(lifecycleSeq !== null ? { lifecycleSeq } : {}),
          });
        }
      });
      return;
    }
    if (op === OP_NETWORK_CHANGED) {
      void runLifecycle(async () => {
        if (engineDestroyed) return;
        saveDhtNodes();
        if (desiredSuspended || dhtSuspended) {
          for (const state of Array.from(tunnels.values())) {
            clearTunnelTimers(state);
            detachRemoteTransport(state);
          }
          return;
        }
        for (const state of Array.from(tunnels.values())) {
          clearTunnelTimers(state);
          detachRemoteTransport(state);
          if (!state.stopped && state.authenticatedOnce) {
            emitEvent(EVT_TUNNEL_STATUS, state.tunnelId, {
              status: "reconnecting",
              ...(state.boundPort > 0 ? { port: state.boundPort } : {}),
              reason: publicErrorMessage("network_changed"),
              clientPublicKey: clientKeypair.publicKeyB64Url,
            });
          }
        }
        if (
          typeof dht.suspend === "function" &&
          typeof dht.resume === "function"
        ) {
          if (!dhtSuspended) {
            dhtSuspended = true;
            await dht.suspend();
          }
          if (desiredSuspended || engineDestroyed) return;
          dhtSuspended = false;
          await dht.resume();
        } else {
          dhtSuspended = false;
          if (typeof dht.refresh === "function") {
            try {
              dht.refresh();
            } catch {
              void 0;
            }
          }
        }
        reconnectActiveTunnels({ force: true });
      });
      return;
    }
    if (op === OP_START_TUNNEL) {
      handleStartTunnel(tunnelId, payload);
      return;
    }
    if (op === OP_STOP_TUNNEL) {
      const existing = tunnels.get(tunnelId);
      if (existing) {
        stopTunnelState(existing, publicErrorMessage("stopped"), true);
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
        stopTunnelState(state, "engine_destroyed", false);
      }
      tunnels.clear();
      await lifecycleChain.catch(() => {});
      await dht.destroy().catch(() => {});
    },
  };
}

module.exports = {
  IPC_HEADER_BYTES,
  MAX_IPC_PAYLOAD_BYTES,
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
  EVT_WORKLET_FATAL,
  LOOPBACK_TOKEN_HEADER,
  LOOPBACK_TOKEN_COOKIE,
  LOOPBACK_TOKEN_QUERY,
  publicErrorMessage,
  peerCookiePrefixFromHex,
  encodeIpcFrame,
  createIpcFrameDecoder,
  createTcpMultiplexer,
  createWirePrimitives,
  inspectAndRewriteHttpHead,
  rewriteHttpResponseHead,
  createWorkletEngine,
};

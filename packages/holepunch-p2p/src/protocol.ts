import * as b4a from "b4a";
import * as c from "compact-encoding";
import type { DhtNodeAddress } from "./dht-cache.js";

export interface CompactEncodingState {
  buffer: Uint8Array | null;
  start: number;
  end: number;
}

export interface CompactEncodingCodec<T> {
  preencode(state: CompactEncodingState, value: T): void;
  encode(state: CompactEncodingState, value: T): void;
  decode(state: CompactEncodingState): T;
}

export const CTRL_PROTOCOL = "bb/p2p-ctrl/v1";
export const TCP_MUX_PROTOCOL = "bb/p2p-tcp/v1";
export const PROTOCOL_VERSION = 1;

export const MAX_CTRL_JSON_BYTES = 8 * 1024;
export const MAX_PING_BYTES = 16;
export const MAX_RELAY_HINTS = 16;
export const MAX_TCP_FRAME_BYTES = 256 * 1024;
export const TCP_SEND_CHUNK_BYTES = 64 * 1024;

export interface CtrlAuthRequest {
  secret?: string;
  deviceName?: string;
}

export interface CtrlAuthResponse {
  ok: boolean;
  deviceId?: string;
  code?: string;
  error?: string;
}

export interface TcpDataFrame {
  streamId: number;
  chunk: Uint8Array;
}

export interface TcpResetFrame {
  streamId: number;
  code: number;
}

export function createBoundedBufferCodec(
  maxBytes: number,
): CompactEncodingCodec<Uint8Array> {
  return {
    preencode(state: CompactEncodingState, value: Uint8Array): void {
      if (value.byteLength > maxBytes) {
        throw new Error(
          `Buffer length ${value.byteLength} exceeds limit ${maxBytes}`,
        );
      }
      c.uint.preencode(state, value.byteLength);
      state.end += value.byteLength;
    },
    encode(state: CompactEncodingState, value: Uint8Array): void {
      if (value.byteLength > maxBytes) {
        throw new Error(
          `Buffer length ${value.byteLength} exceeds limit ${maxBytes}`,
        );
      }
      c.uint.encode(state, value.byteLength);
      if (state.buffer === null) {
        throw new Error("Missing encode target buffer");
      }
      state.buffer.set(value, state.start);
      state.start += value.byteLength;
    },
    decode(state: CompactEncodingState): Uint8Array {
      const length = c.uint.decode(state);
      if (length > maxBytes) {
        throw new Error(`Decoded buffer length ${length} exceeds ${maxBytes}`);
      }
      if (state.buffer === null || state.start + length > state.end) {
        throw new Error("Truncated bounded buffer payload");
      }
      const slice = state.buffer.subarray(state.start, state.start + length);
      state.start += length;
      return Uint8Array.from(slice);
    },
  };
}

export function createBoundedStringCodec(
  maxBytes: number,
): CompactEncodingCodec<string> {
  const bytesCodec = createBoundedBufferCodec(maxBytes);
  return {
    preencode(state: CompactEncodingState, value: string): void {
      bytesCodec.preencode(state, b4a.from(value, "utf8"));
    },
    encode(state: CompactEncodingState, value: string): void {
      bytesCodec.encode(state, b4a.from(value, "utf8"));
    },
    decode(state: CompactEncodingState): string {
      return b4a.toString(bytesCodec.decode(state), "utf8");
    },
  };
}

export function createRelayHintsCodec(): CompactEncodingCodec<
  readonly DhtNodeAddress[]
> {
  const hostCodec = createBoundedStringCodec(128);
  return {
    preencode(
      state: CompactEncodingState,
      value: readonly DhtNodeAddress[],
    ): void {
      const count = Math.min(value.length, MAX_RELAY_HINTS);
      c.uint.preencode(state, count);
      for (let i = 0; i < count; i += 1) {
        const entry = value[i]!;
        hostCodec.preencode(state, entry.host);
        c.uint16.preencode(state, entry.port);
      }
    },
    encode(
      state: CompactEncodingState,
      value: readonly DhtNodeAddress[],
    ): void {
      const count = Math.min(value.length, MAX_RELAY_HINTS);
      c.uint.encode(state, count);
      for (let i = 0; i < count; i += 1) {
        const entry = value[i]!;
        hostCodec.encode(state, entry.host);
        c.uint16.encode(state, entry.port);
      }
    },
    decode(state: CompactEncodingState): DhtNodeAddress[] {
      const count = c.uint.decode(state);
      if (count > MAX_RELAY_HINTS) {
        throw new Error(`Relay hint count ${count} exceeds ${MAX_RELAY_HINTS}`);
      }
      const out: DhtNodeAddress[] = [];
      for (let i = 0; i < count; i += 1) {
        const host = hostCodec.decode(state);
        const port = c.uint16.decode(state);
        if (host.length > 0 && port > 0 && port <= 65_535) {
          out.push({ host, port });
        }
      }
      return out;
    },
  };
}

export function createTcpDataFrameCodec(
  maxChunkBytes: number = MAX_TCP_FRAME_BYTES,
): CompactEncodingCodec<TcpDataFrame> {
  const chunkCodec = createBoundedBufferCodec(maxChunkBytes);
  return {
    preencode(state: CompactEncodingState, value: TcpDataFrame): void {
      c.uint.preencode(state, value.streamId);
      chunkCodec.preencode(state, value.chunk);
    },
    encode(state: CompactEncodingState, value: TcpDataFrame): void {
      c.uint.encode(state, value.streamId);
      chunkCodec.encode(state, value.chunk);
    },
    decode(state: CompactEncodingState): TcpDataFrame {
      const streamId = c.uint.decode(state);
      const chunk = chunkCodec.decode(state);
      return { streamId, chunk };
    },
  };
}

export function createTcpResetFrameCodec(): CompactEncodingCodec<TcpResetFrame> {
  return {
    preencode(state: CompactEncodingState, value: TcpResetFrame): void {
      c.uint.preencode(state, value.streamId);
      c.uint16.preencode(state, value.code);
    },
    encode(state: CompactEncodingState, value: TcpResetFrame): void {
      c.uint.encode(state, value.streamId);
      c.uint16.encode(state, value.code);
    },
    decode(state: CompactEncodingState): TcpResetFrame {
      const streamId = c.uint.decode(state);
      const code = c.uint16.decode(state);
      return { streamId, code };
    },
  };
}

export function parseAuthRequest(raw: string): CtrlAuthRequest | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) {
      return null;
    }
    const candidate = parsed as { secret?: unknown; deviceName?: unknown };
    const result: CtrlAuthRequest = {};
    if (candidate.secret !== undefined) {
      if (typeof candidate.secret !== "string") {
        return null;
      }
      result.secret = candidate.secret;
    }
    if (candidate.deviceName !== undefined) {
      if (typeof candidate.deviceName !== "string") {
        return null;
      }
      result.deviceName = candidate.deviceName.slice(0, 128);
    }
    return result;
  } catch {
    return null;
  }
}

export function parseAuthResponse(raw: string): CtrlAuthResponse | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) {
      return null;
    }
    const candidate = parsed as {
      ok?: unknown;
      deviceId?: unknown;
      code?: unknown;
      error?: unknown;
    };
    if (typeof candidate.ok !== "boolean") {
      return null;
    }
    return {
      ok: candidate.ok,
      ...(typeof candidate.deviceId === "string"
        ? { deviceId: candidate.deviceId }
        : {}),
      ...(typeof candidate.code === "string" ? { code: candidate.code } : {}),
      ...(typeof candidate.error === "string"
        ? { error: candidate.error }
        : {}),
    };
  } catch {
    return null;
  }
}

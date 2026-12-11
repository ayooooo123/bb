import type { Duplex } from "node:stream";
import type { Socket } from "node:net";
import * as c from "compact-encoding";
import type Protomux from "protomux";
import type { ProtomuxChannel, ProtomuxMessage } from "protomux";
import { readP2PStreamBufferedBytes } from "./buffered-bytes.js";
import {
  createTcpDataFrameCodec,
  createTcpResetFrameCodec,
  MAX_TCP_FRAME_BYTES,
  PROTOCOL_VERSION,
  TCP_MUX_PROTOCOL,
  TCP_SEND_CHUNK_BYTES,
  type TcpDataFrame,
  type TcpResetFrame,
} from "./protocol.js";

const DEFAULT_MAX_CONCURRENT_STREAMS = 256;
const DEFAULT_HIGH_WATER_MARK_BYTES = 512 * 1024;
const DEFAULT_LOW_WATER_MARK_BYTES = 256 * 1024;

interface LogicalStreamEntry {
  streamId: number;
  socket: Socket;
  localEnded: boolean;
  remoteEnded: boolean;
  localWritePaused: boolean;
  remotePaused: boolean;
  closed: boolean;
}

export interface TcpMultiplexerOptions {
  mux: Protomux;
  stream: Duplex;
  onIncomingOpen?: (streamId: number) => Socket | null;
  maxConcurrentStreams?: number;
  highWaterMarkBytes?: number;
  lowWaterMarkBytes?: number;
  onActivity?: () => void;
  onClose?: () => void;
}

export class TcpMultiplexer {
  private readonly mux: Protomux;
  private readonly stream: Duplex;
  private readonly onIncomingOpen:
    | ((streamId: number) => Socket | null)
    | undefined;
  private readonly maxConcurrentStreams: number;
  private readonly highWaterMarkBytes: number;
  private readonly lowWaterMarkBytes: number;
  private readonly onActivity: (() => void) | undefined;
  private readonly onClose: (() => void) | undefined;

  private readonly channel: ProtomuxChannel;
  private readonly openMsg: ProtomuxMessage<number>;
  private readonly dataMsg: ProtomuxMessage<TcpDataFrame>;
  private readonly endMsg: ProtomuxMessage<number>;
  private readonly resetMsg: ProtomuxMessage<TcpResetFrame>;
  private readonly pauseMsg: ProtomuxMessage<number>;
  private readonly resumeMsg: ProtomuxMessage<number>;

  private readonly streams = new Map<number, LogicalStreamEntry>();
  private nextStreamId = 1;
  private opened = false;
  private closed = false;
  private transportPaused = false;

  private readonly openPromise: Promise<void>;
  private resolveOpen!: () => void;
  private rejectOpen!: (error: Error) => void;
  private openSettled = false;

  private readonly handleTransportDrain = (): void => {
    this.maybeResumeTransport();
  };

  private readonly handleTransportClose = (): void => {
    this.handleChannelClosed();
  };

  constructor(options: TcpMultiplexerOptions) {
    this.mux = options.mux;
    this.stream = options.stream;
    this.onIncomingOpen = options.onIncomingOpen;
    this.maxConcurrentStreams =
      options.maxConcurrentStreams ?? DEFAULT_MAX_CONCURRENT_STREAMS;
    this.highWaterMarkBytes =
      options.highWaterMarkBytes ?? DEFAULT_HIGH_WATER_MARK_BYTES;
    this.lowWaterMarkBytes =
      options.lowWaterMarkBytes ?? DEFAULT_LOW_WATER_MARK_BYTES;
    this.onActivity = options.onActivity;
    this.onClose = options.onClose;

    this.openPromise = new Promise<void>((resolve, reject) => {
      this.resolveOpen = resolve;
      this.rejectOpen = reject;
    });
    this.openPromise.catch(() => {});

    const channel = this.mux.createChannel({
      protocol: TCP_MUX_PROTOCOL,
      unique: true,
      handshake: c.uint,
      onopen: () => {
        this.opened = true;
        if (!this.openSettled) {
          this.openSettled = true;
          this.resolveOpen();
        }
      },
      onclose: () => {
        this.handleChannelClosed();
      },
      ondestroy: () => {
        this.handleChannelClosed();
      },
    });
    if (channel === null) {
      throw new Error(`Protomux channel ${TCP_MUX_PROTOCOL} already exists`);
    }
    this.channel = channel;

    this.openMsg = channel.addMessage({
      encoding: c.uint,
      onmessage: (streamId) => {
        this.onActivity?.();
        this.handleRemoteOpen(streamId);
      },
    });
    this.dataMsg = channel.addMessage({
      encoding: createTcpDataFrameCodec(MAX_TCP_FRAME_BYTES),
      onmessage: (frame) => {
        this.onActivity?.();
        this.handleRemoteData(frame);
      },
    });
    this.endMsg = channel.addMessage({
      encoding: c.uint,
      onmessage: (streamId) => {
        this.onActivity?.();
        this.handleRemoteEnd(streamId);
      },
    });
    this.resetMsg = channel.addMessage({
      encoding: createTcpResetFrameCodec(),
      onmessage: (frame) => {
        this.onActivity?.();
        this.handleRemoteReset(frame.streamId);
      },
    });
    this.pauseMsg = channel.addMessage({
      encoding: c.uint,
      onmessage: (streamId) => {
        this.onActivity?.();
        this.handleRemotePause(streamId);
      },
    });
    this.resumeMsg = channel.addMessage({
      encoding: c.uint,
      onmessage: (streamId) => {
        this.onActivity?.();
        this.handleRemoteResume(streamId);
      },
    });

    this.stream.on("drain", this.handleTransportDrain);
    this.stream.on("close", this.handleTransportClose);
    const rawStream = this.getRawStream();
    rawStream?.on?.("drain", this.handleTransportDrain);
  }

  get isOpened(): boolean {
    return this.opened && !this.closed;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get activeStreamCount(): number {
    return this.streams.size;
  }

  get bufferedBytes(): number {
    return readP2PStreamBufferedBytes(this.stream, this.mux);
  }

  open(): void {
    if (this.closed) {
      return;
    }
    this.channel.open(PROTOCOL_VERSION);
  }

  whenOpen(): Promise<void> {
    return this.openPromise;
  }

  attachOutboundSocket(socket: Socket): number | null {
    socket.on("error", () => {});
    if (
      !this.opened ||
      this.closed ||
      this.streams.size >= this.maxConcurrentStreams
    ) {
      socket.destroy();
      return null;
    }
    const streamId = this.nextStreamId;
    this.nextStreamId += 1;
    const entry = this.registerSocket(streamId, socket);
    if (this.transportPaused) {
      socket.pause();
    }
    this.safeSend(() => this.openMsg.send(streamId));
    return entry.streamId;
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.handleChannelClosed();
    try {
      this.channel.close();
    } catch {
      return;
    }
  }

  private getRawStream(): Duplex | null {
    const candidate = this.stream as unknown as {
      _rawStream?: Duplex;
      rawStream?: Duplex;
    };
    const raw = candidate._rawStream ?? candidate.rawStream ?? null;
    return raw !== null && raw !== this.stream ? raw : null;
  }

  private safeSend(action: () => void): void {
    if (this.closed || !this.opened) {
      return;
    }
    try {
      action();
    } catch {
      this.handleChannelClosed();
    }
  }

  private registerSocket(streamId: number, socket: Socket): LogicalStreamEntry {
    const entry: LogicalStreamEntry = {
      streamId,
      socket,
      localEnded: false,
      remoteEnded: false,
      localWritePaused: false,
      remotePaused: false,
      closed: false,
    };
    this.streams.set(streamId, entry);

    socket.on("data", (chunk: Buffer | string) => {
      if (entry.closed || this.closed) {
        return;
      }
      const bytes =
        typeof chunk === "string"
          ? Uint8Array.from(Buffer.from(chunk, "utf8"))
          : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      this.sendChunkedData(streamId, bytes);
      this.checkTransportBackpressure();
    });

    socket.on("end", () => {
      if (entry.closed || entry.localEnded) {
        return;
      }
      entry.localEnded = true;
      this.safeSend(() => this.endMsg.send(streamId));
      if (entry.remoteEnded) {
        this.cleanupStream(streamId, false);
      }
    });

    socket.on("error", () => {
      if (entry.closed) {
        return;
      }
      this.cleanupStream(streamId, true);
    });

    socket.on("close", (hadError: boolean) => {
      if (entry.closed) {
        return;
      }
      const needsReset = hadError || !entry.localEnded || !entry.remoteEnded;
      this.cleanupStream(streamId, needsReset);
    });

    return entry;
  }

  private sendChunkedData(streamId: number, bytes: Uint8Array): void {
    if (bytes.byteLength <= TCP_SEND_CHUNK_BYTES) {
      this.safeSend(() => this.dataMsg.send({ streamId, chunk: bytes }));
      return;
    }
    for (
      let offset = 0;
      offset < bytes.byteLength;
      offset += TCP_SEND_CHUNK_BYTES
    ) {
      const end = Math.min(offset + TCP_SEND_CHUNK_BYTES, bytes.byteLength);
      const slice = bytes.subarray(offset, end);
      this.safeSend(() => this.dataMsg.send({ streamId, chunk: slice }));
      if (this.closed) {
        return;
      }
    }
  }

  private checkTransportBackpressure(): void {
    if (this.closed || this.transportPaused) {
      return;
    }
    if (
      readP2PStreamBufferedBytes(this.stream, this.mux) <
      this.highWaterMarkBytes
    ) {
      return;
    }
    this.transportPaused = true;
    for (const entry of this.streams.values()) {
      entry.socket.pause();
    }
  }

  private maybeResumeTransport(): void {
    if (this.closed || !this.transportPaused) {
      return;
    }
    if (
      readP2PStreamBufferedBytes(this.stream, this.mux) > this.lowWaterMarkBytes
    ) {
      return;
    }
    this.transportPaused = false;
    for (const entry of this.streams.values()) {
      if (!entry.remotePaused && !entry.closed) {
        entry.socket.resume();
      }
    }
  }

  private handleRemoteOpen(streamId: number): void {
    if (
      this.closed ||
      this.streams.has(streamId) ||
      this.streams.size >= this.maxConcurrentStreams ||
      this.onIncomingOpen === undefined
    ) {
      this.safeSend(() => this.resetMsg.send({ streamId, code: 1 }));
      return;
    }
    let socket: Socket | null = null;
    try {
      socket = this.onIncomingOpen(streamId);
    } catch {
      socket = null;
    }
    if (socket === null) {
      this.safeSend(() => this.resetMsg.send({ streamId, code: 2 }));
      return;
    }
    this.registerSocket(streamId, socket);
    if (this.transportPaused) {
      socket.pause();
    }
  }

  private handleRemoteData(frame: TcpDataFrame): void {
    const entry = this.streams.get(frame.streamId);
    if (!entry || entry.closed || entry.remoteEnded) {
      return;
    }
    if (entry.socket.destroyed || !entry.socket.writable) {
      this.cleanupStream(frame.streamId, true);
      return;
    }
    const ok = entry.socket.write(frame.chunk);
    if (!ok && !entry.localWritePaused) {
      entry.localWritePaused = true;
      this.safeSend(() => this.pauseMsg.send(frame.streamId));
      entry.socket.once("drain", () => {
        if (entry.closed || this.closed) {
          return;
        }
        entry.localWritePaused = false;
        this.safeSend(() => this.resumeMsg.send(frame.streamId));
      });
    }
  }

  private handleRemoteEnd(streamId: number): void {
    const entry = this.streams.get(streamId);
    if (!entry || entry.closed || entry.remoteEnded) {
      return;
    }
    entry.remoteEnded = true;
    if (!entry.socket.destroyed && entry.socket.writable) {
      entry.socket.end();
    }
    if (entry.localEnded) {
      this.cleanupStream(streamId, false);
    }
  }

  private handleRemoteReset(streamId: number): void {
    const entry = this.streams.get(streamId);
    if (!entry || entry.closed) {
      return;
    }
    entry.closed = true;
    entry.localEnded = true;
    entry.remoteEnded = true;
    this.streams.delete(streamId);
    if (!entry.socket.destroyed) {
      entry.socket.destroy();
    }
  }

  private handleRemotePause(streamId: number): void {
    const entry = this.streams.get(streamId);
    if (!entry || entry.closed) {
      return;
    }
    entry.remotePaused = true;
    entry.socket.pause();
  }

  private handleRemoteResume(streamId: number): void {
    const entry = this.streams.get(streamId);
    if (!entry || entry.closed) {
      return;
    }
    entry.remotePaused = false;
    if (!this.transportPaused) {
      entry.socket.resume();
    }
  }

  private cleanupStream(streamId: number, sendReset: boolean): void {
    const entry = this.streams.get(streamId);
    if (!entry || entry.closed) {
      return;
    }
    entry.closed = true;
    this.streams.delete(streamId);
    if (sendReset) {
      this.safeSend(() => this.resetMsg.send({ streamId, code: 2 }));
    }
    if (!entry.socket.destroyed) {
      entry.socket.destroy();
    }
  }

  private handleChannelClosed(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.opened = false;
    this.stream.off("drain", this.handleTransportDrain);
    this.stream.off("close", this.handleTransportClose);
    const rawStream = this.getRawStream();
    rawStream?.off?.("drain", this.handleTransportDrain);

    for (const entry of Array.from(this.streams.values())) {
      entry.closed = true;
      if (!entry.socket.destroyed) {
        entry.socket.destroy();
      }
    }
    this.streams.clear();

    if (!this.openSettled) {
      this.openSettled = true;
      this.rejectOpen(new Error("TCP multiplexer closed before opening"));
    }
    this.onClose?.();
  }
}

import { randomBytes } from "node:crypto";
import net from "node:net";
import { performance } from "node:perf_hooks";
import type HyperDHT from "hyperdht";
import type { HyperDHTServer, HyperDHTStream } from "hyperdht";
import type Protomux from "protomux";
import type { ProtomuxChannel, ProtomuxMessage } from "protomux";
import { readP2PStreamBufferedBytes } from "./buffered-bytes.js";
import {
  parseRelayThroughKey,
  readCachedDhtNodes,
  writeCachedDhtNodes,
  type DhtNodeAddress,
} from "./dht-cache.js";
import { loadOrCreateP2PKeypair, type P2PKeypair } from "./keypair.js";
import { encodePairingUri } from "./pairing-uri.js";
import {
  DEFAULT_PAIRING_TOKEN_TTL_MS,
  PeerRegistry,
  type PairedDeviceRecord,
  type PairingTokenRecord,
} from "./peer-registry.js";
import {
  assertLoopbackIpv4Host,
  createBoundedBufferCodec,
  createBoundedStringCodec,
  createIsolatedProtomux,
  createRelayHintsCodec,
  CTRL_PROTOCOL,
  LOOPBACK_IPV4_HOST,
  MAX_CTRL_BUFFERED_BYTES,
  MAX_CTRL_JSON_BYTES,
  MAX_PING_BYTES,
  parseAuthRequest,
  PROTOCOL_VERSION,
  safeUintCodec,
  TCP_MUX_PROTOCOL,
  type CtrlAuthResponse,
} from "./protocol.js";
import { TcpMultiplexer } from "./tcp-mux.js";

const DEFAULT_MAX_CONNECTIONS = 32;
const DEFAULT_PRE_AUTH_TIMEOUT_MS = 10_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
const MAX_MISSED_HEARTBEATS = 3;
const DHT_CACHE_LIMIT = 64;
const AUTH_REJECT_FLUSH_MS = 250;

export interface HolepunchP2PServerLogger {
  warn?: (message: string) => void;
  info?: (message: string) => void;
}

export interface HolepunchP2PServerOptions {
  dataDir: string;
  targetPort: number;
  targetHost?: string;
  dhtHost?: string;
  keypair?: P2PKeypair;
  peerRegistry?: PeerRegistry;
  bootstrap?: readonly string[];
  relayThrough?: Uint8Array | null;
  maxConnections?: number;
  maxConcurrentStreamsPerPeer?: number;
  maxStreamWritableBytes?: number;
  maxTotalWritableBytes?: number;
  maxTransportBufferedBytes?: number;
  highWaterMarkBytes?: number;
  lowWaterMarkBytes?: number;
  preAuthTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  now?: () => number;
  logger?: HolepunchP2PServerLogger;
  onStateChange?: () => void;
  onPeerAuthenticated?: (device: PairedDeviceRecord) => void;
  onPeerDisconnected?: (deviceId: string | null) => void;
  onSessionClosed?: () => void;
  onFirewallRejected?: (remotePublicKeyHex: string) => void;
}

export interface CreatePairingOfferResult {
  token: PairingTokenRecord;
  uri: string;
}

interface ActivePeerSession {
  id: string;
  conn: HyperDHTStream;
  mux: Protomux;
  ctrlChannel: ProtomuxChannel;
  authResponseMsg: ProtomuxMessage<string>;
  pingMsg: ProtomuxMessage<Uint8Array>;
  pongMsg: ProtomuxMessage<Uint8Array>;
  relayHintsMsg: ProtomuxMessage<readonly DhtNodeAddress[]>;
  remotePublicKey: Uint8Array;
  remotePublicKeyHex: string;
  authenticated: boolean;
  rejected: boolean;
  preAuthDeadlineMs: number;
  deviceId: string | null;
  tcpMux: TcpMultiplexer | null;
  preAuthTimer: ReturnType<typeof setTimeout> | null;
  rejectCloseTimer: ReturnType<typeof setTimeout> | null;
  missedHeartbeats: number;
  closed: boolean;
}

function waitForAbortSignal(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

export class HolepunchP2PServer {
  private readonly dataDir: string;
  private readonly targetPort: number;
  private readonly targetHost: typeof LOOPBACK_IPV4_HOST;
  private readonly dhtHost: typeof LOOPBACK_IPV4_HOST | undefined;
  private readonly keypair: P2PKeypair;
  private readonly peerRegistry: PeerRegistry;
  private readonly bootstrap: readonly string[] | undefined;
  private readonly relayThrough: Uint8Array | null;
  private readonly maxConnections: number;
  private readonly maxConcurrentStreamsPerPeer: number | undefined;
  private readonly maxStreamWritableBytes: number | undefined;
  private readonly maxTotalWritableBytes: number | undefined;
  private readonly maxTransportBufferedBytes: number | undefined;
  private readonly highWaterMarkBytes: number | undefined;
  private readonly lowWaterMarkBytes: number | undefined;
  private readonly preAuthTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly logger: HolepunchP2PServerLogger | undefined;
  private readonly onStateChange: (() => void) | undefined;
  private readonly onPeerAuthenticated:
    | ((device: PairedDeviceRecord) => void)
    | undefined;
  private readonly onPeerDisconnected:
    | ((deviceId: string | null) => void)
    | undefined;
  private readonly onSessionClosed: (() => void) | undefined;
  private readonly onFirewallRejected:
    | ((remotePublicKeyHex: string) => void)
    | undefined;

  private dht: HyperDHT | null = null;
  private server: HyperDHTServer | null = null;
  private startingDht: HyperDHT | null = null;
  private startingServer: HyperDHTServer | null = null;
  private readonly stopAbort = new AbortController();
  private listening = false;
  private stopped = false;
  private suspended = false;
  private startPromise: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;
  private powerTransition: Promise<void> = Promise.resolve();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private readonly sessions = new Set<ActivePeerSession>();

  constructor(options: HolepunchP2PServerOptions) {
    if (
      !Number.isInteger(options.targetPort) ||
      options.targetPort <= 0 ||
      options.targetPort > 65_535
    ) {
      throw new Error(`Invalid targetPort: ${options.targetPort}`);
    }
    this.dataDir = options.dataDir;
    this.targetPort = options.targetPort;
    this.targetHost = assertLoopbackIpv4Host(
      options.targetHost ?? LOOPBACK_IPV4_HOST,
      "HolepunchP2PServer targetHost",
    );
    this.dhtHost =
      options.dhtHost === undefined
        ? undefined
        : assertLoopbackIpv4Host(options.dhtHost, "HolepunchP2PServer dhtHost");
    this.keypair = options.keypair ?? loadOrCreateP2PKeypair(options.dataDir);
    this.peerRegistry =
      options.peerRegistry ??
      new PeerRegistry({
        dataDir: options.dataDir,
        ...(options.now === undefined ? {} : { now: options.now }),
        onChange: () => {
          this.onStateChange?.();
        },
        onRevoke: (device) => {
          this.disconnectPeerByPublicKeyHex(device.peerPublicKeyHex);
        },
      });
    this.bootstrap = options.bootstrap;
    this.relayThrough =
      options.relayThrough !== undefined
        ? options.relayThrough
        : parseRelayThroughKey(process.env.BB_P2P_RELAY_THROUGH);
    this.maxConnections = options.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
    this.maxConcurrentStreamsPerPeer = options.maxConcurrentStreamsPerPeer;
    this.maxStreamWritableBytes = options.maxStreamWritableBytes;
    this.maxTotalWritableBytes = options.maxTotalWritableBytes;
    this.maxTransportBufferedBytes = options.maxTransportBufferedBytes;
    this.highWaterMarkBytes = options.highWaterMarkBytes;
    this.lowWaterMarkBytes = options.lowWaterMarkBytes;
    this.preAuthTimeoutMs =
      options.preAuthTimeoutMs ?? DEFAULT_PRE_AUTH_TIMEOUT_MS;
    this.heartbeatIntervalMs =
      options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.logger = options.logger;
    this.onStateChange = options.onStateChange;
    this.onPeerAuthenticated = options.onPeerAuthenticated;
    this.onPeerDisconnected = options.onPeerDisconnected;
    this.onSessionClosed = options.onSessionClosed;
    this.onFirewallRejected = options.onFirewallRejected;
  }

  get isListening(): boolean {
    return this.listening && !this.stopped;
  }

  get isSuspended(): boolean {
    return this.suspended;
  }

  get publicKey(): Uint8Array {
    return Uint8Array.from(this.keypair.publicKey);
  }

  get publicKeyHex(): string {
    return this.keypair.publicKeyHex;
  }

  get publicKeyB64(): string {
    return this.keypair.publicKeyB64;
  }

  get publicKeyB64Url(): string {
    return this.keypair.publicKeyB64Url;
  }

  get relayAddresses(): readonly DhtNodeAddress[] {
    return this.server?.relayAddresses ?? [];
  }

  get activeConnectionCount(): number {
    return this.sessions.size;
  }

  get authenticatedConnectionCount(): number {
    let count = 0;
    for (const session of this.sessions) {
      if (session.authenticated) {
        count += 1;
      }
    }
    return count;
  }

  get registry(): PeerRegistry {
    return this.peerRegistry;
  }

  createPairingOffer(
    options: {
      ttlMs?: number;
      deviceName?: string;
      accessCode?: string;
    } = {},
  ): CreatePairingOfferResult {
    const ttlMs = options.ttlMs ?? DEFAULT_PAIRING_TOKEN_TTL_MS;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new Error("Pairing token TTL must be a positive number");
    }
    const normalizedAccessCode =
      options.accessCode === undefined ? undefined : options.accessCode.trim();
    if (
      options.accessCode !== undefined &&
      (normalizedAccessCode === undefined || normalizedAccessCode.length === 0)
    ) {
      throw new Error("Access code must not be empty when provided");
    }
    const normalizedDeviceName =
      options.deviceName === undefined ? undefined : options.deviceName.trim();
    if (
      options.deviceName !== undefined &&
      (normalizedDeviceName === undefined || normalizedDeviceName.length === 0)
    ) {
      throw new Error("Device name must not be empty when provided");
    }

    encodePairingUri({
      serverPublicKey: this.keypair.publicKey,
      pairingSecret: "0123456789abcdef0123456789abcdef",
      ...(normalizedAccessCode === undefined
        ? {}
        : { accessCode: normalizedAccessCode }),
    });

    const token = this.peerRegistry.createPairingToken({
      ttlMs,
      ...(normalizedDeviceName === undefined
        ? {}
        : { deviceName: normalizedDeviceName }),
      ...(normalizedAccessCode === undefined
        ? {}
        : { accessCode: normalizedAccessCode }),
    });
    try {
      const uri = encodePairingUri({
        serverPublicKey: this.keypair.publicKey,
        pairingSecret: token.secret,
        ...(normalizedAccessCode === undefined
          ? {}
          : { accessCode: normalizedAccessCode }),
      });
      return { token, uri };
    } catch (error) {
      this.peerRegistry.cancelPairingToken(token.tokenId);
      throw error;
    }
  }

  listDevices(
    options: { includeRevoked?: boolean } = {},
  ): PairedDeviceRecord[] {
    return this.peerRegistry.listDevices(options);
  }

  revokeDevice(deviceId: string): PairedDeviceRecord | null {
    const existing = this.peerRegistry.getDevice(deviceId);
    try {
      const revoked = this.peerRegistry.revokeDevice(deviceId);
      if (revoked !== null) {
        this.disconnectPeerByPublicKeyHex(revoked.peerPublicKeyHex);
      }
      return revoked;
    } catch (error) {
      if (existing !== null) {
        this.disconnectPeerByPublicKeyHex(existing.peerPublicKeyHex);
      }
      throw error;
    }
  }

  disconnectPeerByPublicKeyHex(peerPublicKeyHex: string): number {
    let closedCount = 0;
    for (const session of Array.from(this.sessions)) {
      if (session.remotePublicKeyHex === peerPublicKeyHex) {
        this.terminateSession(session);
        closedCount += 1;
      }
    }
    return closedCount;
  }

  refresh(): void {
    try {
      this.dht?.refresh();
    } catch {
      return;
    }
  }

  suspend(): Promise<void> {
    this.powerTransition = this.powerTransition
      .then(async () => {
        if (this.startPromise !== null) {
          await this.startPromise.catch(() => {});
        }
        const dht = this.dht;
        if (this.stopped || this.suspended || !dht) {
          return;
        }
        this.suspended = true;
        await this.persistDhtNodes(dht);
        if (this.stopped) {
          return;
        }
        if (typeof dht.suspend === "function") {
          await dht.suspend();
        }
        this.onStateChange?.();
      })
      .catch((error: unknown) => {
        this.logger?.warn?.(
          `HyperDHT suspend failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    return this.powerTransition;
  }

  resume(): Promise<void> {
    this.powerTransition = this.powerTransition
      .then(async () => {
        if (this.startPromise !== null) {
          await this.startPromise.catch(() => {});
        }
        const dht = this.dht;
        if (this.stopped || !dht) {
          return;
        }
        const wasSuspended = this.suspended;
        this.suspended = false;
        if (wasSuspended && typeof dht.resume === "function") {
          await dht.resume();
        } else {
          this.refresh();
        }
        this.onStateChange?.();
      })
      .catch((error: unknown) => {
        this.logger?.warn?.(
          `HyperDHT resume failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    return this.powerTransition;
  }

  start(): Promise<void> {
    if (this.stopped) {
      return Promise.reject(
        new Error("HolepunchP2PServer has already been stopped"),
      );
    }
    if (this.listening) {
      return Promise.resolve();
    }
    if (this.startPromise !== null) {
      return this.startPromise;
    }

    const pending = (async () => {
      const cachedNodes =
        this.bootstrap === undefined
          ? await Promise.race([
              readCachedDhtNodes(this.dataDir),
              waitForAbortSignal(this.stopAbort.signal).then(() => []),
            ])
          : [];
      if (this.stopped || this.stopAbort.signal.aborted) {
        throw new Error("HolepunchP2PServer stopped during startup");
      }
      const { default: HyperDHTCtor } = await Promise.race([
        import("hyperdht"),
        waitForAbortSignal(this.stopAbort.signal).then(() => {
          throw new Error("HolepunchP2PServer stopped during startup");
        }),
      ]);
      if (this.stopped || this.stopAbort.signal.aborted) {
        throw new Error("HolepunchP2PServer stopped during startup");
      }
      const dhtOptions = {
        ...(this.bootstrap !== undefined ? { bootstrap: this.bootstrap } : {}),
        ...(this.dhtHost !== undefined ? { host: this.dhtHost } : {}),
        ...(cachedNodes.length > 0 ? { nodes: cachedNodes } : {}),
      };
      const dht = new HyperDHTCtor(
        Object.keys(dhtOptions).length > 0 ? dhtOptions : undefined,
      );
      dht.on?.("error", (error) => {
        this.logger?.warn?.(`HyperDHT error: ${error.message}`);
      });

      const server = dht.createServer(
        {
          reusableSocket: true,
          ...(this.relayThrough !== null
            ? { relayThrough: this.relayThrough }
            : {}),
          firewall: (remotePublicKey) => this.shouldRejectPeer(remotePublicKey),
        },
        (conn) => {
          this.handleIncomingConnection(conn);
        },
      );
      server.on?.("error", (error) => {
        this.logger?.warn?.(`HyperDHT server error: ${error.message}`);
      });

      this.startingDht = dht;
      this.startingServer = server;

      try {
        const listenPromise = server.listen({
          publicKey: Buffer.from(this.keypair.publicKey),
          secretKey: Buffer.from(this.keypair.secretKey),
        });
        listenPromise.catch(() => {});
        await Promise.race([
          listenPromise,
          waitForAbortSignal(this.stopAbort.signal),
        ]);
      } catch (error) {
        if (this.startingServer === server) this.startingServer = null;
        if (this.startingDht === dht) this.startingDht = null;
        await server.close().catch(() => {});
        await dht.destroy().catch(() => {});
        if (this.stopped) {
          throw new Error("HolepunchP2PServer stopped during startup");
        }
        throw error;
      }

      if (this.startingServer === server) this.startingServer = null;
      if (this.startingDht === dht) this.startingDht = null;

      if (this.stopped || this.stopAbort.signal.aborted) {
        await server.close().catch(() => {});
        await dht.destroy().catch(() => {});
        throw new Error("HolepunchP2PServer stopped during startup");
      }

      this.dht = dht;
      this.server = server;
      this.listening = true;
      this.startHeartbeat();
      this.onStateChange?.();

      if (this.bootstrap === undefined) {
        void dht
          .ready()
          .then(() => this.persistDhtNodes(dht))
          .catch(() => {});
      }
    })().finally(() => {
      if (this.startPromise === pending) {
        this.startPromise = null;
      }
    });

    this.startPromise = pending;
    return pending;
  }

  stop(): Promise<void> {
    if (this.stopPromise !== null) {
      return this.stopPromise;
    }
    this.stopped = true;
    this.listening = false;

    let resolveStop!: () => void;
    const pending = new Promise<void>((resolve) => {
      resolveStop = resolve;
    });
    this.stopPromise = pending;

    if (!this.stopAbort.signal.aborted) {
      this.stopAbort.abort(new Error("HolepunchP2PServer stopped"));
    }

    void (async () => {
      this.stopHeartbeat();

      for (const session of Array.from(this.sessions)) {
        this.terminateSession(session);
      }
      this.sessions.clear();

      const inflightServer = this.startingServer;
      const inflightDht = this.startingDht;
      this.startingServer = null;
      this.startingDht = null;

      const closePair = async (
        targetServer: HyperDHTServer | null,
        targetDht: HyperDHT | null,
      ): Promise<void> => {
        if (targetServer !== null) {
          await targetServer.close().catch(() => {});
        }
        if (targetDht !== null) {
          await targetDht.destroy().catch(() => {});
        }
      };

      const inflightClosePromise =
        inflightServer !== null || inflightDht !== null
          ? closePair(inflightServer, inflightDht)
          : Promise.resolve();

      if (this.startPromise !== null) {
        await this.startPromise.catch(() => {});
      }
      await this.powerTransition.catch(() => {});

      for (const session of Array.from(this.sessions)) {
        this.terminateSession(session);
      }
      this.sessions.clear();

      const server = this.server;
      const dht = this.dht;
      this.server = null;
      this.dht = null;

      if (dht !== null) {
        await this.persistDhtNodes(dht);
      }

      const activeClosePromise =
        server !== null || dht !== null
          ? closePair(
              server !== inflightServer ? server : null,
              dht !== inflightDht ? dht : null,
            )
          : Promise.resolve();

      await Promise.all([inflightClosePromise, activeClosePromise]);
      this.onStateChange?.();
    })().finally(() => {
      resolveStop();
    });

    return pending;
  }

  private async persistDhtNodes(dht: HyperDHT): Promise<void> {
    if (this.bootstrap !== undefined) {
      return;
    }
    try {
      await writeCachedDhtNodes(
        this.dataDir,
        dht.toArray({ limit: DHT_CACHE_LIMIT }),
      );
    } catch {
      return;
    }
  }

  private shouldRejectPeer(remotePublicKey: Uint8Array | undefined): boolean {
    if (this.stopped || this.sessions.size >= this.maxConnections) {
      return true;
    }
    if (!remotePublicKey || remotePublicKey.byteLength !== 32) {
      return true;
    }
    const hex = Buffer.from(remotePublicKey).toString("hex");
    if (this.peerRegistry.isPeerRevoked(remotePublicKey)) {
      this.onFirewallRejected?.(hex);
      return true;
    }
    if (this.peerRegistry.isPeerAllowed(remotePublicKey)) {
      return false;
    }
    if (this.peerRegistry.hasActivePairingWindow()) {
      return false;
    }
    this.onFirewallRejected?.(hex);
    return true;
  }

  private handleIncomingConnection(conn: HyperDHTStream): void {
    conn.on("error", () => {});
    const remotePublicKey = conn.remotePublicKey;
    if (this.shouldRejectPeer(remotePublicKey) || !remotePublicKey) {
      conn.destroy();
      return;
    }

    const remoteKeyCopy = Uint8Array.from(remotePublicKey);
    const remotePublicKeyHex = Buffer.from(remoteKeyCopy).toString("hex");

    let session: ActivePeerSession | null = null;
    const mux = createIsolatedProtomux(conn, () => {
      if (session !== null) {
        this.terminateSession(session);
      } else {
        conn.destroy();
      }
    });

    const ctrlChannel = mux.createChannel({
      protocol: CTRL_PROTOCOL,
      unique: true,
      handshake: safeUintCodec,
      onopen: () => {
        if (session === null || session.closed || session.rejected) {
          return;
        }
        const hints = this.relayAddresses;
        if (hints.length > 0) {
          try {
            session.relayHintsMsg.send(hints);
          } catch {
            return;
          }
        }
      },
      onclose: () => {
        if (session !== null) {
          this.terminateSession(session);
        }
      },
      ondestroy: () => {
        if (session !== null) {
          this.terminateSession(session);
        }
      },
    });

    if (ctrlChannel === null) {
      conn.destroy();
      return;
    }

    const authStringCodec = createBoundedStringCodec(MAX_CTRL_JSON_BYTES);
    const pingCodec = createBoundedBufferCodec(MAX_PING_BYTES);

    ctrlChannel.addMessage({
      encoding: authStringCodec,
      onmessage: (raw) => {
        if (session !== null) {
          this.handleAuthRequest(session, raw);
        }
      },
    });
    const authResponseMsg = ctrlChannel.addMessage({
      encoding: authStringCodec,
    });
    const pingMsg = ctrlChannel.addMessage({
      encoding: pingCodec,
      onmessage: (payload) => {
        if (
          session === null ||
          session.closed ||
          session.rejected ||
          !session.authenticated
        ) {
          return;
        }
        session.missedHeartbeats = 0;
        if (
          readP2PStreamBufferedBytes(session.conn, session.mux) >=
          MAX_CTRL_BUFFERED_BYTES
        ) {
          return;
        }
        try {
          session.pongMsg.send(payload);
        } catch {
          this.terminateSession(session);
        }
      },
    });
    const pongMsg = ctrlChannel.addMessage({
      encoding: pingCodec,
      onmessage: () => {
        if (session !== null && session.authenticated && !session.closed) {
          session.missedHeartbeats = 0;
        }
      },
    });
    const relayHintsMsg = ctrlChannel.addMessage({
      encoding: createRelayHintsCodec(),
    });

    const createdSession: ActivePeerSession = {
      id: `sess_${randomBytes(6).toString("hex")}`,
      conn,
      mux,
      ctrlChannel,
      authResponseMsg,
      pingMsg,
      pongMsg,
      relayHintsMsg,
      remotePublicKey: remoteKeyCopy,
      remotePublicKeyHex,
      authenticated: false,
      rejected: false,
      preAuthDeadlineMs: performance.now() + this.preAuthTimeoutMs,
      deviceId: null,
      tcpMux: null,
      preAuthTimer: null,
      rejectCloseTimer: null,
      missedHeartbeats: 0,
      closed: false,
    };
    session = createdSession;

    mux.pair({ protocol: TCP_MUX_PROTOCOL }, () => {
      if (
        createdSession.closed ||
        createdSession.rejected ||
        !createdSession.authenticated
      ) {
        this.terminateSession(createdSession);
        return;
      }
      if (createdSession.tcpMux !== null) {
        return;
      }
      createdSession.tcpMux = new TcpMultiplexer({
        mux: createdSession.mux,
        stream: createdSession.conn,
        ...(this.maxConcurrentStreamsPerPeer === undefined
          ? {}
          : { maxConcurrentStreams: this.maxConcurrentStreamsPerPeer }),
        ...(this.maxStreamWritableBytes === undefined
          ? {}
          : { maxStreamWritableBytes: this.maxStreamWritableBytes }),
        ...(this.maxTotalWritableBytes === undefined
          ? {}
          : { maxTotalWritableBytes: this.maxTotalWritableBytes }),
        ...(this.maxTransportBufferedBytes === undefined
          ? {}
          : { maxTransportBufferedBytes: this.maxTransportBufferedBytes }),
        ...(this.highWaterMarkBytes === undefined
          ? {}
          : { highWaterMarkBytes: this.highWaterMarkBytes }),
        ...(this.lowWaterMarkBytes === undefined
          ? {}
          : { lowWaterMarkBytes: this.lowWaterMarkBytes }),
        onIncomingOpen: () =>
          net.connect({
            port: this.targetPort,
            host: this.targetHost,
            allowHalfOpen: true,
          }),
        onActivity: () => {
          createdSession.missedHeartbeats = 0;
        },
        onClose: () => {
          this.terminateSession(createdSession);
        },
      });
      createdSession.tcpMux.open();
    });

    createdSession.preAuthTimer = setTimeout(() => {
      if (
        !createdSession.authenticated &&
        !createdSession.closed &&
        !createdSession.rejected
      ) {
        this.rejectAndCloseSession(createdSession, {
          ok: false,
          code: "pre_auth_timeout",
          error: "Authentication timed out",
        });
      }
    }, this.preAuthTimeoutMs);
    createdSession.preAuthTimer.unref?.();

    this.sessions.add(createdSession);
    conn.on("close", () => {
      this.terminateSession(createdSession);
    });

    ctrlChannel.open(PROTOCOL_VERSION);
  }

  private handleAuthRequest(session: ActivePeerSession, raw: string): void {
    if (session.closed || session.authenticated || session.rejected) {
      return;
    }
    if (performance.now() >= session.preAuthDeadlineMs) {
      this.rejectAndCloseSession(session, {
        ok: false,
        code: "pre_auth_timeout",
        error: "Authentication timed out",
      });
      return;
    }
    const request = parseAuthRequest(raw);
    if (request === null) {
      this.rejectAndCloseSession(session, {
        ok: false,
        code: "invalid_request",
        error: "Malformed authentication payload",
      });
      return;
    }

    let device: PairedDeviceRecord | null = null;
    if (request.secret !== undefined) {
      const redeemed = this.peerRegistry.redeemPairingToken(
        request.secret,
        session.remotePublicKey,
        request.deviceName,
      );
      if (!redeemed.ok) {
        this.rejectAndCloseSession(session, {
          ok: false,
          code: redeemed.code,
          error: redeemed.error,
        });
        return;
      }
      device = redeemed.device;
    } else {
      device = this.peerRegistry.getActiveDeviceByPublicKey(
        session.remotePublicKey,
      );
      if (device === null) {
        this.rejectAndCloseSession(session, {
          ok: false,
          code: "unauthorized",
          error: "Peer is not paired or has been revoked",
        });
        return;
      }
    }

    if (session.preAuthTimer !== null) {
      clearTimeout(session.preAuthTimer);
      session.preAuthTimer = null;
    }
    session.authenticated = true;
    session.deviceId = device.deviceId;
    session.missedHeartbeats = 0;

    try {
      session.authResponseMsg.send(
        JSON.stringify({
          ok: true,
          deviceId: device.deviceId,
        } satisfies CtrlAuthResponse),
      );
    } catch {
      this.terminateSession(session);
      return;
    }

    this.onPeerAuthenticated?.(device);
    this.onStateChange?.();
  }

  private rejectAndCloseSession(
    session: ActivePeerSession,
    response: CtrlAuthResponse,
  ): void {
    if (session.closed || session.rejected) {
      return;
    }
    session.rejected = true;
    if (session.preAuthTimer !== null) {
      clearTimeout(session.preAuthTimer);
      session.preAuthTimer = null;
    }
    if (!session.ctrlChannel.opened || session.ctrlChannel.closed) {
      this.terminateSession(session);
      return;
    }
    try {
      session.authResponseMsg.send(JSON.stringify(response));
    } catch {
      this.terminateSession(session);
      return;
    }
    if (session.rejectCloseTimer === null) {
      session.rejectCloseTimer = setTimeout(() => {
        this.terminateSession(session);
      }, AUTH_REJECT_FLUSH_MS);
      session.rejectCloseTimer.unref?.();
    }
  }

  private terminateSession(session: ActivePeerSession): void {
    if (session.closed) {
      return;
    }
    session.closed = true;
    session.rejected = true;
    if (session.preAuthTimer !== null) {
      clearTimeout(session.preAuthTimer);
      session.preAuthTimer = null;
    }
    if (session.rejectCloseTimer !== null) {
      clearTimeout(session.rejectCloseTimer);
      session.rejectCloseTimer = null;
    }
    const wasAuthenticated = session.authenticated;
    const deviceId = session.deviceId;
    this.sessions.delete(session);
    session.tcpMux?.close();
    session.tcpMux = null;
    try {
      session.ctrlChannel.close();
    } catch {
      void 0;
    }
    try {
      session.conn.destroy();
    } catch {
      void 0;
    }
    if (wasAuthenticated) {
      this.onPeerDisconnected?.(deviceId);
      this.onStateChange?.();
    }
    this.onSessionClosed?.();
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer !== null || this.heartbeatIntervalMs <= 0) {
      return;
    }
    this.heartbeatTimer = setInterval(() => {
      if (this.stopped || this.suspended) {
        return;
      }
      for (const session of Array.from(this.sessions)) {
        if (!session.authenticated || session.closed) {
          continue;
        }
        session.missedHeartbeats += 1;
        if (session.missedHeartbeats > MAX_MISSED_HEARTBEATS) {
          this.terminateSession(session);
          continue;
        }
        if (
          readP2PStreamBufferedBytes(session.conn, session.mux) >=
          MAX_CTRL_BUFFERED_BYTES
        ) {
          continue;
        }
        try {
          session.pingMsg.send(randomBytes(4));
        } catch {
          this.terminateSession(session);
        }
      }
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }
}

import { randomBytes } from "node:crypto";
import net from "node:net";
import * as c from "compact-encoding";
import type HyperDHT from "hyperdht";
import type { HyperDHTServer, HyperDHTStream } from "hyperdht";
import Protomux, { type ProtomuxChannel, type ProtomuxMessage } from "protomux";
import {
  parseRelayThroughKey,
  readCachedDhtNodes,
  writeCachedDhtNodes,
  type DhtNodeAddress,
} from "./dht-cache.js";
import { loadOrCreateP2PKeypair, type P2PKeypair } from "./keypair.js";
import { encodePairingUri } from "./pairing-uri.js";
import {
  PeerRegistry,
  type PairedDeviceRecord,
  type PairingTokenRecord,
} from "./peer-registry.js";
import {
  createBoundedBufferCodec,
  createBoundedStringCodec,
  createRelayHintsCodec,
  CTRL_PROTOCOL,
  MAX_CTRL_JSON_BYTES,
  MAX_PING_BYTES,
  parseAuthRequest,
  PROTOCOL_VERSION,
  TCP_MUX_PROTOCOL,
  type CtrlAuthResponse,
} from "./protocol.js";
import { TcpMultiplexer } from "./tcp-mux.js";

const DEFAULT_MAX_CONNECTIONS = 32;
const DEFAULT_PRE_AUTH_TIMEOUT_MS = 10_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
const MAX_MISSED_HEARTBEATS = 3;
const STOP_TIMEOUT_MS = 5_000;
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
  keypair?: P2PKeypair;
  peerRegistry?: PeerRegistry;
  bootstrap?: readonly string[];
  relayThrough?: Uint8Array | null;
  maxConnections?: number;
  maxConcurrentStreamsPerPeer?: number;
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
  deviceId: string | null;
  tcpMux: TcpMultiplexer | null;
  preAuthTimer: ReturnType<typeof setTimeout> | null;
  rejectCloseTimer: ReturnType<typeof setTimeout> | null;
  missedHeartbeats: number;
  closed: boolean;
}

export class HolepunchP2PServer {
  private readonly dataDir: string;
  private readonly targetPort: number;
  private readonly targetHost: string;
  private readonly keypair: P2PKeypair;
  private readonly peerRegistry: PeerRegistry;
  private readonly bootstrap: readonly string[] | undefined;
  private readonly relayThrough: Uint8Array | null;
  private readonly maxConnections: number;
  private readonly maxConcurrentStreamsPerPeer: number | undefined;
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
  private listening = false;
  private stopped = false;
  private suspended = false;
  private powerTransition: Promise<void> = Promise.resolve();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private readonly sessions = new Set<ActivePeerSession>();

  constructor(options: HolepunchP2PServerOptions) {
    this.dataDir = options.dataDir;
    this.targetPort = options.targetPort;
    this.targetHost = options.targetHost ?? "127.0.0.1";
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
    const token = this.peerRegistry.createPairingToken(options);
    const uri = encodePairingUri({
      serverPublicKey: this.keypair.publicKey,
      pairingSecret: token.secret,
      ...(options.accessCode === undefined
        ? {}
        : { accessCode: options.accessCode }),
    });
    return { token, uri };
  }

  listDevices(
    options: { includeRevoked?: boolean } = {},
  ): PairedDeviceRecord[] {
    return this.peerRegistry.listDevices(options);
  }

  revokeDevice(deviceId: string): PairedDeviceRecord | null {
    const revoked = this.peerRegistry.revokeDevice(deviceId);
    if (revoked !== null) {
      this.disconnectPeerByPublicKeyHex(revoked.peerPublicKeyHex);
    }
    return revoked;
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
        const dht = this.dht;
        if (this.stopped || this.suspended || !dht) {
          return;
        }
        this.suspended = true;
        await this.persistDhtNodes(dht);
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

  async start(): Promise<void> {
    if (this.listening || this.stopped) {
      return;
    }
    const cachedNodes =
      this.bootstrap === undefined
        ? await readCachedDhtNodes(this.dataDir)
        : [];
    if (this.stopped) {
      return;
    }
    const { default: HyperDHTCtor } = await import("hyperdht");
    const dhtOptions = {
      ...(this.bootstrap !== undefined ? { bootstrap: this.bootstrap } : {}),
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

    try {
      await server.listen({
        publicKey: Buffer.from(this.keypair.publicKey),
        secretKey: Buffer.from(this.keypair.secretKey),
      });
    } catch (error) {
      await server.close().catch(() => {});
      await dht.destroy().catch(() => {});
      throw error;
    }

    if (this.stopped) {
      await server.close().catch(() => {});
      await dht.destroy().catch(() => {});
      return;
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
  }

  async stop(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.listening = false;
    this.stopHeartbeat();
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

    await Promise.race([
      (async () => {
        await server?.close().catch(() => {});
        await dht?.destroy().catch(() => {});
      })(),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, STOP_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    this.onStateChange?.();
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
    if (this.peerRegistry.isPeerAllowed(remotePublicKey)) {
      return false;
    }
    if (this.peerRegistry.hasActivePairingWindow()) {
      return false;
    }
    this.onFirewallRejected?.(Buffer.from(remotePublicKey).toString("hex"));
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
    const mux = Protomux.from(conn);

    let session!: ActivePeerSession;

    const ctrlChannel = mux.createChannel({
      protocol: CTRL_PROTOCOL,
      unique: true,
      handshake: c.uint,
      onopen: () => {
        if (session.closed) {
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
        this.terminateSession(session);
      },
      ondestroy: () => {
        this.terminateSession(session);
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
        this.handleAuthRequest(session, raw);
      },
    });
    const authResponseMsg = ctrlChannel.addMessage({
      encoding: authStringCodec,
    });
    const pingMsg = ctrlChannel.addMessage({
      encoding: pingCodec,
      onmessage: (payload) => {
        session.missedHeartbeats = 0;
        if (!session.closed) {
          try {
            session.pongMsg.send(payload);
          } catch {
            return;
          }
        }
      },
    });
    const pongMsg = ctrlChannel.addMessage({
      encoding: pingCodec,
      onmessage: () => {
        session.missedHeartbeats = 0;
      },
    });
    const relayHintsMsg = ctrlChannel.addMessage({
      encoding: createRelayHintsCodec(),
    });

    session = {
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
      deviceId: null,
      tcpMux: null,
      preAuthTimer: null,
      rejectCloseTimer: null,
      missedHeartbeats: 0,
      closed: false,
    };

    session.preAuthTimer = setTimeout(() => {
      if (!session.authenticated && !session.closed) {
        this.rejectAndCloseSession(session, {
          ok: false,
          code: "pre_auth_timeout",
          error: "Authentication timed out",
        });
      }
    }, this.preAuthTimeoutMs);
    session.preAuthTimer.unref?.();

    this.sessions.add(session);
    conn.on("close", () => {
      this.terminateSession(session);
    });

    ctrlChannel.open(PROTOCOL_VERSION);
  }

  private handleAuthRequest(session: ActivePeerSession, raw: string): void {
    if (session.closed || session.authenticated) {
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

    session.mux.pair({ protocol: TCP_MUX_PROTOCOL }, () => {
      if (session.closed || !session.authenticated || session.tcpMux !== null) {
        return;
      }
      session.tcpMux = new TcpMultiplexer({
        mux: session.mux,
        stream: session.conn,
        ...(this.maxConcurrentStreamsPerPeer === undefined
          ? {}
          : { maxConcurrentStreams: this.maxConcurrentStreamsPerPeer }),
        onIncomingOpen: () =>
          net.connect({
            port: this.targetPort,
            host: this.targetHost,
            allowHalfOpen: true,
          }),
        onActivity: () => {
          session.missedHeartbeats = 0;
        },
        onClose: () => {
          this.terminateSession(session);
        },
      });
      session.tcpMux.open();
    });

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
    if (session.closed) {
      return;
    }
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

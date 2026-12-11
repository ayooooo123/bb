import net, {
  type AddressInfo,
  type Server as NetServer,
  type Socket,
} from "node:net";
import * as c from "compact-encoding";
import type HyperDHT from "hyperdht";
import type { HyperDHTStream } from "hyperdht";
import Protomux, { type ProtomuxChannel } from "protomux";
import type { DhtNodeAddress } from "./dht-cache.js";
import { loadOrCreateP2PKeypair, type P2PKeypair } from "./keypair.js";
import { decodePublicKeyBase64Url } from "./pairing-uri.js";
import {
  createBoundedBufferCodec,
  createBoundedStringCodec,
  createRelayHintsCodec,
  CTRL_PROTOCOL,
  MAX_CTRL_JSON_BYTES,
  MAX_PING_BYTES,
  parseAuthResponse,
  PROTOCOL_VERSION,
  type CtrlAuthRequest,
} from "./protocol.js";
import { TcpMultiplexer } from "./tcp-mux.js";

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;

export class HolepunchP2PAuthError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "HolepunchP2PAuthError";
    this.code = code;
  }
}

export interface HolepunchP2PClientOptions {
  serverPublicKey: Uint8Array | string;
  keypair?: P2PKeypair;
  dataDir?: string;
  pairingSecret?: string;
  deviceName?: string;
  localPort?: number;
  localHost?: string;
  bootstrap?: readonly string[];
  relayAddresses?: readonly DhtNodeAddress[];
  relayThrough?: Uint8Array | null;
  connectTimeoutMs?: number;
  maxConcurrentStreams?: number;
  onRelayHints?: (hints: readonly DhtNodeAddress[]) => void;
  onClose?: () => void;
}

function resolveServerPublicKey(input: Uint8Array | string): Uint8Array {
  if (input instanceof Uint8Array) {
    if (input.byteLength !== 32) {
      throw new Error(
        `Expected 32-byte server public key, received ${input.byteLength} bytes`,
      );
    }
    return Uint8Array.from(input);
  }
  if (/^[0-9a-fA-F]{64}$/u.test(input)) {
    return Uint8Array.from(Buffer.from(input, "hex"));
  }
  return decodePublicKeyBase64Url(input);
}

export class HolepunchP2PClient {
  private readonly serverPublicKey: Uint8Array;
  private readonly keypair: P2PKeypair | undefined;
  private readonly dataDir: string | undefined;
  private readonly pairingSecret: string | undefined;
  private readonly deviceName: string | undefined;
  private readonly requestedLocalPort: number;
  private readonly localHost: string;
  private readonly bootstrap: readonly string[] | undefined;
  private readonly relayAddresses: readonly DhtNodeAddress[] | undefined;
  private readonly relayThrough: Uint8Array | null | undefined;
  private readonly connectTimeoutMs: number;
  private readonly maxConcurrentStreams: number | undefined;
  private readonly onRelayHints:
    | ((hints: readonly DhtNodeAddress[]) => void)
    | undefined;
  private readonly onClose: (() => void) | undefined;

  private dht: HyperDHT | null = null;
  private conn: HyperDHTStream | null = null;
  private ctrlChannel: ProtomuxChannel | null = null;
  private tcpMux: TcpMultiplexer | null = null;
  private localServer: NetServer | null = null;
  private readonly localSockets = new Set<Socket>();
  private boundPort: number | null = null;
  private authenticatedDeviceId: string | null = null;
  private receivedRelayHints: DhtNodeAddress[] = [];
  private closed = false;

  constructor(options: HolepunchP2PClientOptions) {
    this.serverPublicKey = resolveServerPublicKey(options.serverPublicKey);
    this.keypair = options.keypair;
    this.dataDir = options.dataDir;
    this.pairingSecret = options.pairingSecret;
    this.deviceName = options.deviceName;
    this.requestedLocalPort = options.localPort ?? 0;
    this.localHost = options.localHost ?? "127.0.0.1";
    this.bootstrap = options.bootstrap;
    this.relayAddresses = options.relayAddresses;
    this.relayThrough = options.relayThrough;
    this.connectTimeoutMs =
      options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.maxConcurrentStreams = options.maxConcurrentStreams;
    this.onRelayHints = options.onRelayHints;
    this.onClose = options.onClose;
  }

  get localPort(): number | null {
    return this.boundPort;
  }

  get localBaseUrl(): string | null {
    return this.boundPort === null
      ? null
      : `http://${this.localHost}:${this.boundPort}`;
  }

  get deviceId(): string | null {
    return this.authenticatedDeviceId;
  }

  get relayHints(): readonly DhtNodeAddress[] {
    return this.receivedRelayHints;
  }

  get isConnected(): boolean {
    return (
      !this.closed &&
      this.authenticatedDeviceId !== null &&
      this.tcpMux !== null &&
      this.tcpMux.isOpened
    );
  }

  async connect(): Promise<{
    deviceId: string;
    localPort: number;
    localBaseUrl: string;
  }> {
    if (this.closed) {
      throw new Error("HolepunchP2PClient has already been closed");
    }
    const { default: HyperDHTCtor } = await import("hyperdht");
    const effectiveKeypair =
      this.keypair ??
      (this.dataDir !== undefined
        ? loadOrCreateP2PKeypair(
            this.dataDir,
            "holepunch-p2p-client-keypair.json",
          )
        : HyperDHTCtor.keyPair());

    const dhtOptions = {
      ephemeral: true,
      ...(this.bootstrap !== undefined ? { bootstrap: this.bootstrap } : {}),
    };
    const dht = new HyperDHTCtor(dhtOptions);
    dht.on?.("error", () => {});
    this.dht = dht;

    try {
      await dht.ready();
      if (typeof dht.fullyBootstrapped === "function") {
        await dht.fullyBootstrapped();
      }
      if (this.closed) {
        throw new Error("Client closed during DHT bootstrap");
      }

      const conn = dht.connect(Buffer.from(this.serverPublicKey), {
        reusableSocket: true,
        fastOpen: true,
        localConnection: true,
        ...(this.relayAddresses !== undefined && this.relayAddresses.length > 0
          ? { relayAddresses: this.relayAddresses }
          : {}),
        ...(this.relayThrough !== undefined && this.relayThrough !== null
          ? { relayThrough: this.relayThrough }
          : {}),
        keyPair: {
          publicKey: Buffer.from(effectiveKeypair.publicKey),
          secretKey: Buffer.from(effectiveKeypair.secretKey),
        },
      });
      this.conn = conn;

      const mux = Protomux.from(conn);
      const deviceId = await this.performControlAuth(conn, mux);
      this.authenticatedDeviceId = deviceId;

      const tcpMux = new TcpMultiplexer({
        mux,
        stream: conn,
        ...(this.maxConcurrentStreams === undefined
          ? {}
          : { maxConcurrentStreams: this.maxConcurrentStreams }),
        onClose: () => {
          void this.close();
        },
      });
      this.tcpMux = tcpMux;
      tcpMux.open();
      await this.raceWithTimeout(
        tcpMux.whenOpen(),
        "TCP multiplexer channel open",
      );

      const localPort = await this.startLocalProxyServer(tcpMux);
      this.boundPort = localPort;
      return {
        deviceId,
        localPort,
        localBaseUrl: `http://${this.localHost}:${localPort}`,
      };
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    const localServer = this.localServer;
    const tcpMux = this.tcpMux;
    const ctrlChannel = this.ctrlChannel;
    const conn = this.conn;
    const dht = this.dht;
    this.localServer = null;
    this.tcpMux = null;
    this.ctrlChannel = null;
    this.conn = null;
    this.dht = null;
    this.boundPort = null;

    tcpMux?.close();
    for (const socket of Array.from(this.localSockets)) {
      socket.destroy();
    }
    this.localSockets.clear();
    if (localServer !== null) {
      await new Promise<void>((resolve) => {
        localServer.close(() => resolve());
      });
    }
    try {
      ctrlChannel?.close();
    } catch {
      void 0;
    }
    try {
      conn?.destroy();
    } catch {
      void 0;
    }
    if (dht !== null) {
      await dht.destroy().catch(() => {});
    }
    this.onClose?.();
  }

  private performControlAuth(
    conn: HyperDHTStream,
    mux: Protomux,
  ): Promise<string> {
    return this.raceWithTimeout(
      new Promise<string>((resolve, reject) => {
        let settled = false;
        const finishResolve = (deviceId: string): void => {
          if (settled) {
            return;
          }
          settled = true;
          resolve(deviceId);
        };
        const finishReject = (error: Error): void => {
          if (settled) {
            return;
          }
          settled = true;
          reject(error);
        };

        conn.on("error", (error: Error) => {
          finishReject(error);
        });
        conn.on("close", () => {
          finishReject(
            new Error("P2P connection closed before authentication completed"),
          );
          if (settled && !this.closed) {
            void this.close();
          }
        });

        const authStringCodec = createBoundedStringCodec(MAX_CTRL_JSON_BYTES);
        const pingCodec = createBoundedBufferCodec(MAX_PING_BYTES);

        const ctrlChannel = mux.createChannel({
          protocol: CTRL_PROTOCOL,
          unique: true,
          handshake: c.uint,
          onopen: () => {
            const payload: CtrlAuthRequest = {
              ...(this.pairingSecret === undefined
                ? {}
                : { secret: this.pairingSecret }),
              ...(this.deviceName === undefined
                ? {}
                : { deviceName: this.deviceName }),
            };
            try {
              authRequestMsg.send(JSON.stringify(payload));
            } catch (error) {
              finishReject(
                error instanceof Error ? error : new Error(String(error)),
              );
            }
          },
          onclose: () => {
            finishReject(new Error("Control channel closed before auth"));
            if (settled && !this.closed) {
              void this.close();
            }
          },
          ondestroy: () => {
            finishReject(new Error("Control channel destroyed before auth"));
            if (settled && !this.closed) {
              void this.close();
            }
          },
        });

        if (ctrlChannel === null) {
          finishReject(new Error(`Failed to open ${CTRL_PROTOCOL} channel`));
          return;
        }
        this.ctrlChannel = ctrlChannel;

        const authRequestMsg = ctrlChannel.addMessage({
          encoding: authStringCodec,
        });
        ctrlChannel.addMessage({
          encoding: authStringCodec,
          onmessage: (raw) => {
            const response = parseAuthResponse(raw);
            if (response === null) {
              finishReject(new Error("Invalid auth response from peer"));
              return;
            }
            if (!response.ok || !response.deviceId) {
              finishReject(
                new HolepunchP2PAuthError(
                  response.code ?? "auth_failed",
                  response.error ?? "Peer authentication rejected",
                ),
              );
              return;
            }
            finishResolve(response.deviceId);
          },
        });
        ctrlChannel.addMessage({
          encoding: pingCodec,
          onmessage: (payload) => {
            if (!this.closed) {
              try {
                pongMsg.send(payload);
              } catch {
                return;
              }
            }
          },
        });
        const pongMsg = ctrlChannel.addMessage({
          encoding: pingCodec,
        });
        ctrlChannel.addMessage({
          encoding: createRelayHintsCodec(),
          onmessage: (hints) => {
            this.receivedRelayHints = [...hints];
            this.onRelayHints?.(this.receivedRelayHints);
          },
        });

        ctrlChannel.open(PROTOCOL_VERSION);
      }),
      "P2P control authentication",
    );
  }

  private startLocalProxyServer(tcpMux: TcpMultiplexer): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      const server = net.createServer({ allowHalfOpen: true }, (socket) => {
        this.localSockets.add(socket);
        socket.once("close", () => {
          this.localSockets.delete(socket);
        });
        tcpMux.attachOutboundSocket(socket);
      });
      this.localServer = server;
      const onListenError = (error: Error): void => {
        reject(error);
      };
      server.once("error", onListenError);
      server.listen(this.requestedLocalPort, this.localHost, () => {
        server.off("error", onListenError);
        server.on("error", () => {});
        const address = server.address() as AddressInfo | null;
        if (address === null) {
          reject(new Error("Local TCP proxy failed to resolve bound port"));
          return;
        }
        resolve(address.port);
      });
    });
  }

  private raceWithTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error(
            `Timed out waiting for ${label} (${this.connectTimeoutMs}ms)`,
          ),
        );
      }, this.connectTimeoutMs);
      timer.unref?.();
      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  }
}

import net, {
  type AddressInfo,
  type Server as NetServer,
  type Socket,
} from "node:net";
import type HyperDHT from "hyperdht";
import type { HyperDHTStream } from "hyperdht";
import type Protomux from "protomux";
import type { ProtomuxChannel } from "protomux";
import { readP2PStreamBufferedBytes } from "./buffered-bytes.js";
import type { DhtNodeAddress } from "./dht-cache.js";
import { loadOrCreateP2PKeypair, type P2PKeypair } from "./keypair.js";
import {
  assertValidEd25519PublicKey,
  decodePublicKeyBase64Url,
} from "./pairing-uri.js";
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
  parseAuthResponse,
  PROTOCOL_VERSION,
  safeUintCodec,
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
  dhtHost?: string;
  bootstrap?: readonly string[];
  relayAddresses?: readonly DhtNodeAddress[];
  relayThrough?: Uint8Array | null;
  connectTimeoutMs?: number;
  maxConcurrentStreams?: number;
  maxStreamWritableBytes?: number;
  maxTotalWritableBytes?: number;
  maxTransportBufferedBytes?: number;
  highWaterMarkBytes?: number;
  lowWaterMarkBytes?: number;
  onRelayHints?: (hints: readonly DhtNodeAddress[]) => void;
  onClose?: () => void;
}

export interface HolepunchP2PConnectResult {
  deviceId: string;
  localPort: number;
  localBaseUrl: string;
}

function resolveServerPublicKey(input: Uint8Array | string): Uint8Array {
  if (input instanceof Uint8Array) {
    return assertValidEd25519PublicKey(input);
  }
  if (/^[0-9a-fA-F]{64}$/u.test(input)) {
    return assertValidEd25519PublicKey(
      Uint8Array.from(Buffer.from(input, "hex")),
    );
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
  private readonly localHost: typeof LOOPBACK_IPV4_HOST;
  private readonly dhtHost: typeof LOOPBACK_IPV4_HOST | undefined;
  private readonly bootstrap: readonly string[] | undefined;
  private readonly relayAddresses: readonly DhtNodeAddress[] | undefined;
  private readonly relayThrough: Uint8Array | null | undefined;
  private readonly connectTimeoutMs: number;
  private readonly maxConcurrentStreams: number | undefined;
  private readonly maxStreamWritableBytes: number | undefined;
  private readonly maxTotalWritableBytes: number | undefined;
  private readonly maxTransportBufferedBytes: number | undefined;
  private readonly highWaterMarkBytes: number | undefined;
  private readonly lowWaterMarkBytes: number | undefined;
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
  private readonly closeAbort = new AbortController();
  private boundPort: number | null = null;
  private authenticatedDeviceId: string | null = null;
  private receivedRelayHints: DhtNodeAddress[] = [];
  private hasConnected = false;
  private closed = false;
  private closeNotified = false;
  private connectPromise: Promise<HolepunchP2PConnectResult> | null = null;
  private closePromise: Promise<void> | null = null;

  constructor(options: HolepunchP2PClientOptions) {
    this.serverPublicKey = resolveServerPublicKey(options.serverPublicKey);
    this.keypair = options.keypair;
    this.dataDir = options.dataDir;
    this.pairingSecret = options.pairingSecret;
    this.deviceName = options.deviceName;
    this.requestedLocalPort = options.localPort ?? 0;
    this.localHost = assertLoopbackIpv4Host(
      options.localHost ?? LOOPBACK_IPV4_HOST,
      "HolepunchP2PClient localHost",
    );
    this.dhtHost =
      options.dhtHost === undefined
        ? undefined
        : assertLoopbackIpv4Host(options.dhtHost, "HolepunchP2PClient dhtHost");
    this.bootstrap = options.bootstrap;
    this.relayAddresses = options.relayAddresses;
    this.relayThrough = options.relayThrough;
    this.connectTimeoutMs =
      options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.maxConcurrentStreams = options.maxConcurrentStreams;
    this.maxStreamWritableBytes = options.maxStreamWritableBytes;
    this.maxTotalWritableBytes = options.maxTotalWritableBytes;
    this.maxTransportBufferedBytes = options.maxTransportBufferedBytes;
    this.highWaterMarkBytes = options.highWaterMarkBytes;
    this.lowWaterMarkBytes = options.lowWaterMarkBytes;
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

  connect(): Promise<HolepunchP2PConnectResult> {
    if (this.closed) {
      return Promise.reject(
        new Error("HolepunchP2PClient has already been closed"),
      );
    }
    if (this.connectPromise !== null) {
      return this.connectPromise;
    }
    if (
      this.hasConnected ||
      this.dht !== null ||
      this.localServer !== null ||
      this.conn !== null
    ) {
      return Promise.reject(
        new Error("HolepunchP2PClient is already connected"),
      );
    }

    const pending = this.connectInternal().finally(() => {
      if (this.connectPromise === pending) {
        this.connectPromise = null;
      }
    });
    this.connectPromise = pending;
    return pending;
  }

  private async connectInternal(): Promise<HolepunchP2PConnectResult> {
    const { default: HyperDHTCtor } = await import("hyperdht");
    if (this.closed) {
      throw new Error("Client closed before DHT startup");
    }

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
      ...(this.dhtHost !== undefined ? { host: this.dhtHost } : {}),
    };
    const dht = new HyperDHTCtor(dhtOptions);
    dht.on?.("error", () => {});
    this.dht = dht;

    try {
      await this.raceWithTimeout(dht.ready(), "client DHT ready");
      if (typeof dht.fullyBootstrapped === "function") {
        await this.raceWithTimeout(
          dht.fullyBootstrapped(),
          "client DHT bootstrap",
        );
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
      conn.on("error", () => {});
      this.conn = conn;

      const mux = createIsolatedProtomux(conn, () => {
        void this.close();
      });
      const deviceId = await this.performControlAuth(conn, mux);
      if (this.closed) {
        throw new Error("Client closed during control authentication");
      }
      this.authenticatedDeviceId = deviceId;

      const tcpMux = new TcpMultiplexer({
        mux,
        stream: conn,
        ...(this.maxConcurrentStreams === undefined
          ? {}
          : { maxConcurrentStreams: this.maxConcurrentStreams }),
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
      if (this.closed) {
        throw new Error("Client closed during TCP multiplexer open");
      }

      const localPort = await this.startLocalProxyServer(tcpMux);
      if (this.closed) {
        throw new Error("Client closed while starting local proxy");
      }
      this.boundPort = localPort;
      this.hasConnected = true;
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

  close(): Promise<void> {
    if (this.closePromise !== null) {
      return this.closePromise;
    }
    this.closed = true;
    let resolveClose!: () => void;
    const pending = new Promise<void>((resolve) => {
      resolveClose = resolve;
    });
    this.closePromise = pending;

    if (!this.closeAbort.signal.aborted) {
      this.closeAbort.abort(new Error("HolepunchP2PClient closed"));
    }

    void (async () => {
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
          if (!localServer.listening) {
            try {
              localServer.close(() => resolve());
            } catch {
              resolve();
            }
            return;
          }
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
      if (!this.closeNotified) {
        this.closeNotified = true;
        this.onClose?.();
      }
    })().finally(() => {
      resolveClose();
    });

    return pending;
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
          handshake: safeUintCodec,
          onopen: () => {
            if (this.closed) {
              finishReject(new Error("Client closed before control open"));
              return;
            }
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
            if (this.closed || this.conn === null) {
              return;
            }
            if (
              readP2PStreamBufferedBytes(conn, mux) >= MAX_CTRL_BUFFERED_BYTES
            ) {
              return;
            }
            try {
              pongMsg.send(payload);
            } catch {
              void this.close();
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
      if (this.closed || this.closeAbort.signal.aborted) {
        reject(new Error("Client closed before starting local proxy"));
        return;
      }
      let settled = false;
      const server = net.createServer({ allowHalfOpen: true }, (socket) => {
        if (this.closed) {
          socket.destroy();
          return;
        }
        this.localSockets.add(socket);
        socket.once("close", () => {
          this.localSockets.delete(socket);
        });
        tcpMux.attachOutboundSocket(socket);
      });
      this.localServer = server;

      const cleanupListeners = (): void => {
        server.off("error", onListenError);
        server.off("listening", onListening);
        this.closeAbort.signal.removeEventListener("abort", onAbort);
      };

      const onAbort = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanupListeners();
        server.on("error", () => {});
        if (this.localServer === server) {
          this.localServer = null;
        }
        if (server.listening) {
          server.close(() => {});
        } else {
          server.once("listening", () => {
            server.close(() => {});
          });
          try {
            server.close(() => {});
          } catch {
            void 0;
          }
        }
        reject(new Error("Client closed while local proxy was binding"));
      };

      const onListenError = (error: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanupListeners();
        if (this.localServer === server) {
          this.localServer = null;
        }
        reject(error);
      };

      const onListening = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanupListeners();
        server.on("error", () => {});
        if (this.closed) {
          if (this.localServer === server) {
            this.localServer = null;
          }
          server.close(() => {
            reject(new Error("Client closed while local proxy was binding"));
          });
          return;
        }
        const address = server.address() as AddressInfo | null;
        if (address === null) {
          reject(new Error("Local TCP proxy failed to resolve bound port"));
          return;
        }
        resolve(address.port);
      };

      this.closeAbort.signal.addEventListener("abort", onAbort, { once: true });
      server.once("error", onListenError);
      server.once("listening", onListening);
      server.listen(this.requestedLocalPort, this.localHost);
    });
  }

  private raceWithTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
    if (this.closed || this.closeAbort.signal.aborted) {
      return Promise.reject(
        new Error(`Client closed while waiting for ${label}`),
      );
    }
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        clearTimeout(timer);
        this.closeAbort.signal.removeEventListener("abort", onAbort);
      };
      const onAbort = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(new Error(`Client closed while waiting for ${label}`));
      };
      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(
          new Error(
            `Timed out waiting for ${label} (${this.connectTimeoutMs}ms)`,
          ),
        );
      }, this.connectTimeoutMs);
      timer.unref?.();
      this.closeAbort.signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          resolve(value);
        },
        (error: unknown) => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  }
}

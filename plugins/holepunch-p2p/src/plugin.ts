import {
  assertLoopbackIpv4Host,
  DEFAULT_PAIRING_TOKEN_TTL_MS,
  HolepunchP2PServer,
  type CreatePairingOfferResult,
  type HolepunchP2PServerOptions,
  type PairedDeviceRecord,
} from "@bb/holepunch-p2p";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { registerHolepunchP2PCli } from "./cli.js";
import {
  createRpcHandlers,
  holepunchP2pRpcContract,
  type HolepunchP2PControls,
} from "./rpc.js";
import {
  HOLEPUNCH_P2P_REALTIME_CHANNEL,
  listDevicesInputSchema,
  pairRequestSchema,
  revokeDeviceInputSchema,
  type HolepunchP2PState,
  type HolepunchP2PStatus,
  type ListDevicesInput,
  type ListDevicesOutput,
  type PairingOfferInfo,
  type PairRequestInput,
  type RevokeDeviceInput,
  type RevokeDeviceOutput,
} from "./types.js";

const BB_P2P_INGRESS_URL_SYMBOL = Symbol.for("bb.holepunchP2p.ingressBaseUrl");

export interface ManagedP2PTransport {
  readonly isListening: boolean;
  readonly publicKeyB64Url: string;
  readonly publicKeyHex: string;
  readonly activeConnectionCount: number;
  readonly registry: {
    activePairingTokenCount(): number;
  };
  start(): Promise<void>;
  stop(): Promise<void>;
  createPairingOffer(options?: {
    ttlMs?: number;
    deviceName?: string;
    accessCode?: string;
  }): CreatePairingOfferResult;
  listDevices(options?: { includeRevoked?: boolean }): PairedDeviceRecord[];
  revokeDevice(deviceId: string): PairedDeviceRecord | null;
}

export interface HolepunchP2PPluginOptions {
  dataDir?: string;
  targetBaseUrl?: string;
  allowDirectLoopbackFallback?: boolean;
  bootstrap?: readonly string[];
  relayThrough?: Uint8Array | null;
  maxConnections?: number;
  preAuthTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  now?: () => number;
  autoStart?: boolean;
  createTransport?: (options: HolepunchP2PServerOptions) => ManagedP2PTransport;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseBootstrapEnv(raw: string | undefined): string[] | undefined {
  if (!raw) {
    return undefined;
  }
  const nodes = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return nodes.length > 0 ? nodes : undefined;
}

function readRegisteredP2PIngressBaseUrl(): string | null {
  const store = globalThis as Record<symbol, unknown>;
  const value = store[BB_P2P_INGRESS_URL_SYMBOL];
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function parseLoopbackTarget(baseUrl: string): {
  host: "127.0.0.1";
  port: number;
} {
  const parsed = new URL(baseUrl);
  if (parsed.protocol !== "http:") {
    throw new Error(
      `Invalid loopback target protocol (${parsed.protocol}); expected http:`,
    );
  }
  const host = assertLoopbackIpv4Host(
    parsed.hostname,
    "Holepunch P2P target URL host",
  );
  const port =
    parsed.port.length > 0 ? Number.parseInt(parsed.port, 10) : Number.NaN;
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    throw new Error(`Invalid loopback target URL port: ${baseUrl}`);
  }
  return { host, port };
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

export function createHolepunchP2PPlugin(
  options: HolepunchP2PPluginOptions = {},
) {
  return async function plugin(bb: BbPluginApi): Promise<void> {
    let transport: ManagedP2PTransport | null = null;
    let startingTransport: ManagedP2PTransport | null = null;
    let startAbortController: AbortController | null = null;
    let startGeneration = 0;
    let state: HolepunchP2PState = "stopped";
    let lastError: string | null = null;
    let startPromise: Promise<ManagedP2PTransport> | null = null;
    let stopPromise: Promise<void> | null = null;
    let disposed = false;

    const createTransport =
      options.createTransport ??
      ((serverOptions: HolepunchP2PServerOptions): ManagedP2PTransport =>
        new HolepunchP2PServer(serverOptions));

    function resolveTargetBaseUrl(): string {
      if (options.targetBaseUrl !== undefined) {
        return options.targetBaseUrl;
      }
      const ingressUrl = readRegisteredP2PIngressBaseUrl();
      if (ingressUrl !== null) {
        return ingressUrl;
      }
      if (options.allowDirectLoopbackFallback === true) {
        return bb.server.loopbackBaseUrl;
      }
      throw new Error(
        "Dedicated P2P ingress listener is not registered on this server",
      );
    }

    function currentTarget(): string {
      try {
        return resolveTargetBaseUrl();
      } catch {
        return "http://127.0.0.1:0";
      }
    }

    function snapshot(): HolepunchP2PStatus {
      const devices = transport?.listDevices({ includeRevoked: false }) ?? [];
      return {
        state,
        publicKeyB64Url: transport?.publicKeyB64Url ?? null,
        publicKeyHex: transport?.publicKeyHex ?? null,
        target: currentTarget(),
        activeConnections: transport?.activeConnectionCount ?? 0,
        activePairingTokens: transport?.registry.activePairingTokenCount() ?? 0,
        pairedDeviceCount: devices.length,
        devices,
        error: lastError,
      };
    }

    function publishStatus(): void {
      if (disposed) {
        return;
      }
      bb.realtime.publish(HOLEPUNCH_P2P_REALTIME_CHANNEL, snapshot());
    }

    async function ensureStarted(): Promise<ManagedP2PTransport> {
      if (disposed) {
        throw new Error("Holepunch P2P plugin has been disposed");
      }
      if (stopPromise !== null) {
        await stopPromise;
        if (disposed) {
          throw new Error("Holepunch P2P plugin has been disposed");
        }
      }
      if (transport !== null && transport.isListening) {
        return transport;
      }
      if (startPromise !== null) {
        return startPromise;
      }

      const generation = ++startGeneration;
      const attemptAbort = new AbortController();
      startAbortController = attemptAbort;
      const pending = (async () => {
        state = "starting";
        lastError = null;
        publishStatus();

        let instance: ManagedP2PTransport | null = null;
        try {
          const targetUrl = resolveTargetBaseUrl();
          const { host, port } = parseLoopbackTarget(targetUrl);
          const dataDir =
            options.dataDir ?? bb.storage.experimental_directory();
          const bootstrap =
            options.bootstrap ??
            parseBootstrapEnv(process.env.BB_P2P_BOOTSTRAP);

          instance = createTransport({
            dataDir,
            targetHost: host,
            targetPort: port,
            ...(bootstrap === undefined ? {} : { bootstrap }),
            ...(options.relayThrough === undefined
              ? {}
              : { relayThrough: options.relayThrough }),
            ...(options.maxConnections === undefined
              ? {}
              : { maxConnections: options.maxConnections }),
            ...(options.preAuthTimeoutMs === undefined
              ? {}
              : { preAuthTimeoutMs: options.preAuthTimeoutMs }),
            ...(options.heartbeatIntervalMs === undefined
              ? {}
              : { heartbeatIntervalMs: options.heartbeatIntervalMs }),
            ...(options.now === undefined ? {} : { now: options.now }),
            logger: {
              warn: (message) => bb.log.warn(message),
              info: (message) => bb.log.info(message),
            },
            onStateChange: () => {
              publishStatus();
            },
            onPeerAuthenticated: (device) => {
              bb.log.info(
                `Holepunch P2P peer connected: ${device.deviceId} (${device.name})`,
              );
              publishStatus();
            },
            onPeerDisconnected: () => {
              publishStatus();
            },
          });
          startingTransport = instance;
          if (
            disposed ||
            attemptAbort.signal.aborted ||
            generation !== startGeneration
          ) {
            await instance.stop().catch(() => {});
            throw new Error("Holepunch P2P startup cancelled");
          }

          const startedInstance = instance;
          const startCall = startedInstance.start();
          startCall.then(
            () => {
              if (
                disposed ||
                attemptAbort.signal.aborted ||
                generation !== startGeneration
              ) {
                void startedInstance.stop().catch(() => {});
              }
            },
            () => {},
          );
          await Promise.race([
            startCall,
            waitForAbort(attemptAbort.signal).then(() => {
              throw new Error("Holepunch P2P startup cancelled");
            }),
          ]);
        } catch (error) {
          if (startingTransport === instance) {
            startingTransport = null;
          }
          if (startAbortController === attemptAbort) {
            startAbortController = null;
          }
          if (instance !== null) {
            await instance.stop().catch(() => {});
          }
          if (!disposed && generation === startGeneration) {
            state = "error";
            lastError = errorText(error);
            publishStatus();
          }
          throw error;
        }

        if (startingTransport === instance) {
          startingTransport = null;
        }
        if (startAbortController === attemptAbort) {
          startAbortController = null;
        }
        if (
          disposed ||
          attemptAbort.signal.aborted ||
          generation !== startGeneration
        ) {
          await instance.stop().catch(() => {});
          state = "stopped";
          throw new Error("Holepunch P2P plugin was stopped during startup");
        }

        transport = instance;
        state = "running";
        lastError = null;
        publishStatus();
        return instance;
      })().finally(() => {
        if (startAbortController === attemptAbort) {
          startAbortController = null;
        }
        if (startPromise === pending) {
          startPromise = null;
        }
      });

      startPromise = pending;
      return pending;
    }

    function stopTransport(): Promise<void> {
      if (stopPromise !== null) {
        return stopPromise;
      }
      startGeneration += 1;
      let resolveStop!: () => void;
      const pending = new Promise<void>((resolve) => {
        resolveStop = resolve;
      });
      stopPromise = pending;

      const attemptAbort = startAbortController;
      startAbortController = null;
      if (attemptAbort !== null && !attemptAbort.signal.aborted) {
        attemptAbort.abort();
      }
      const inflight = startingTransport;
      startingTransport = null;
      if (inflight !== null) {
        void inflight.stop().catch(() => {});
      }

      void (async () => {
        if (startPromise !== null) {
          await startPromise.catch(() => {});
        }
        const current = transport;
        transport = null;
        state = "stopped";
        if (current !== null) {
          await current.stop().catch((error: unknown) => {
            bb.log.warn(`Holepunch P2P stop failed: ${errorText(error)}`);
          });
        }
        if (inflight !== null && inflight !== current) {
          await inflight.stop().catch(() => {});
        }
        publishStatus();
      })().finally(() => {
        if (stopPromise === pending) {
          stopPromise = null;
        }
        resolveStop();
      });

      return pending;
    }

    async function resolveOptionalAccessCode(
      explicitCode: string | undefined,
    ): Promise<string | undefined> {
      if (explicitCode !== undefined) {
        return explicitCode;
      }
      try {
        const session = await bb.sdk.experimental_access.session();
        if (!session.requireSignIn) {
          return undefined;
        }
        const pairing = await bb.sdk.experimental_access.createPairing();
        return pairing.code;
      } catch {
        return undefined;
      }
    }

    const controls: HolepunchP2PControls = {
      async status(): Promise<HolepunchP2PStatus> {
        return snapshot();
      },
      async pair(rawInput: PairRequestInput): Promise<PairingOfferInfo> {
        const input = pairRequestSchema.parse(rawInput);
        const active = await ensureStarted();
        const accessCode = await resolveOptionalAccessCode(input.accessCode);
        const ttlMs =
          input.ttlSeconds === undefined
            ? DEFAULT_PAIRING_TOKEN_TTL_MS
            : input.ttlSeconds * 1_000;
        const offer = active.createPairingOffer({
          ttlMs,
          ...(input.deviceName === undefined
            ? {}
            : { deviceName: input.deviceName }),
          ...(accessCode === undefined ? {} : { accessCode }),
        });
        publishStatus();
        return {
          tokenId: offer.token.tokenId,
          uri: offer.uri,
          expiresAt: offer.token.expiresAt,
          accessCodeIncluded: accessCode !== undefined,
        };
      },
      async devices(rawInput: ListDevicesInput): Promise<ListDevicesOutput> {
        const input = listDevicesInputSchema.parse(rawInput);
        const current = transport ?? (await ensureStarted());
        return {
          devices: current.listDevices({
            includeRevoked: input.includeRevoked ?? false,
          }),
        };
      },
      async revoke(rawInput: RevokeDeviceInput): Promise<RevokeDeviceOutput> {
        const input = revokeDeviceInputSchema.parse(rawInput);
        const current = transport ?? (await ensureStarted());
        const revoked = current.revokeDevice(input.deviceId);
        if (revoked === null) {
          throw new Error(`Paired device "${input.deviceId}" was not found`);
        }
        const nextStatus = snapshot();
        publishStatus();
        return {
          device: revoked,
          status: nextStatus,
        };
      },
    };

    bb.rpc.register(holepunchP2pRpcContract, createRpcHandlers(controls));
    registerHolepunchP2PCli(bb, controls);

    bb.onDispose(async () => {
      disposed = true;
      await stopTransport();
    });

    const autoStart = options.autoStart ?? process.env.BB_P2P_DISABLED !== "1";

    bb.background.service("p2p-transport", {
      async start(signal) {
        let stopTriggered: Promise<void> | null = null;
        const onSignalAbort = (): void => {
          if (stopTriggered === null) {
            stopTriggered = stopTransport();
          }
        };
        if (signal.aborted) {
          onSignalAbort();
          await stopTriggered;
          return;
        }
        signal.addEventListener("abort", onSignalAbort, { once: true });
        try {
          if (autoStart) {
            try {
              await ensureStarted();
            } catch (error) {
              if (!signal.aborted && !disposed) {
                bb.log.warn(
                  `Holepunch P2P failed to start: ${errorText(error)}`,
                );
              }
            }
          }
          await waitForAbort(signal);
        } finally {
          signal.removeEventListener("abort", onSignalAbort);
        }
        await (stopTriggered ?? stopTransport());
      },
    });
  };
}

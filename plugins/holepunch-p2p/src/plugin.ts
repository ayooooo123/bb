import {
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
  type HolepunchP2PState,
  type HolepunchP2PStatus,
  type ListDevicesInput,
  type ListDevicesOutput,
  type PairingOfferInfo,
  type PairRequestInput,
  type RevokeDeviceInput,
  type RevokeDeviceOutput,
} from "./types.js";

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

function parseLoopbackTarget(baseUrl: string): { host: string; port: number } {
  const parsed = new URL(baseUrl);
  const port =
    parsed.port.length > 0
      ? Number.parseInt(parsed.port, 10)
      : parsed.protocol === "https:"
        ? 443
        : 80;
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    throw new Error(`Invalid loopback target URL: ${baseUrl}`);
  }
  return {
    host: parsed.hostname === "localhost" ? "127.0.0.1" : parsed.hostname,
    port,
  };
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
    let state: HolepunchP2PState = "stopped";
    let lastError: string | null = null;
    let startPromise: Promise<ManagedP2PTransport> | null = null;
    let disposed = false;

    const createTransport =
      options.createTransport ??
      ((serverOptions: HolepunchP2PServerOptions): ManagedP2PTransport =>
        new HolepunchP2PServer(serverOptions));

    function currentTarget(): string {
      try {
        return bb.server.loopbackBaseUrl;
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
      if (transport !== null && transport.isListening) {
        return transport;
      }
      if (startPromise !== null) {
        return startPromise;
      }

      startPromise = (async () => {
        state = "starting";
        lastError = null;
        publishStatus();

        const targetUrl = bb.server.loopbackBaseUrl;
        const { host, port } = parseLoopbackTarget(targetUrl);
        const dataDir = options.dataDir ?? bb.storage.experimental_directory();
        const bootstrap =
          options.bootstrap ?? parseBootstrapEnv(process.env.BB_P2P_BOOTSTRAP);

        const instance = createTransport({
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

        try {
          await instance.start();
        } catch (error) {
          state = "error";
          lastError = errorText(error);
          publishStatus();
          throw error;
        }

        if (disposed) {
          await instance.stop().catch(() => {});
          throw new Error("Holepunch P2P plugin was disposed during startup");
        }

        transport = instance;
        state = "running";
        lastError = null;
        publishStatus();
        return instance;
      })().finally(() => {
        startPromise = null;
      });

      return startPromise;
    }

    async function stopTransport(): Promise<void> {
      const current = transport;
      transport = null;
      state = "stopped";
      if (current !== null) {
        await current.stop().catch((error: unknown) => {
          bb.log.warn(`Holepunch P2P stop failed: ${errorText(error)}`);
        });
      }
      publishStatus();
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
      async pair(input: PairRequestInput): Promise<PairingOfferInfo> {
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
      async devices(input: ListDevicesInput): Promise<ListDevicesOutput> {
        const current = transport ?? (await ensureStarted());
        return {
          devices: current.listDevices({
            includeRevoked: input.includeRevoked ?? false,
          }),
        };
      },
      async revoke(input: RevokeDeviceInput): Promise<RevokeDeviceOutput> {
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
        if (autoStart) {
          try {
            await ensureStarted();
          } catch (error) {
            bb.log.warn(`Holepunch P2P failed to start: ${errorText(error)}`);
          }
        }
        await waitForAbort(signal);
        await stopTransport();
      },
    });
  };
}

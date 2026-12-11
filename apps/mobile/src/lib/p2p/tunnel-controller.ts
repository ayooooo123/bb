import type { AppStateLike } from "../realtime/app-state";
import {
  P2P_LOOPBACK_TOKEN_HEADER,
  P2P_LOOPBACK_TOKEN_QUERY,
  type BbHolepunchP2pBridge,
  type P2PTunnelEvent,
  type StartedP2PTunnel,
} from "./bridge-types";
import {
  deterministicP2PLocalPort,
  P2P_LOOPBACK_HOST,
  p2pLoopbackUrl,
} from "./deterministic-port";

export const BACKGROUND_SUSPEND_GRACE_MS = 15_000;

export interface EnsureP2PTunnelOptions {
  serverPublicKey: string;
  pairingSecret?: string;
  localPort?: number;
  deviceName?: string;
  timeoutMs?: number;
}

export interface ActiveP2PTunnel {
  tunnelId: number;
  serverPublicKey: string;
  localPort: number;
  localBaseUrl: string;
  clientPublicKey: string;
  deviceId: string;
  loopbackToken: string;
  status: "ready";
}

export interface MobileP2PTunnelControllerDeps {
  bridge: BbHolepunchP2pBridge;
  appState?: AppStateLike;
  suspendGraceMs?: number;
  onTunnelClosed?: (serverPublicKey: string, reason?: string) => void;
  onNetworkChanged?: () => void;
}

interface PendingStartEntry {
  promise: Promise<ActiveP2PTunnel>;
  withPairingSecret: boolean;
  cancelled: boolean;
}

function parseLoopbackPort(rawUrl: string): number | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname !== P2P_LOOPBACK_HOST) return null;
    const port = Number(parsed.port);
    return Number.isInteger(port) && port > 0 && port <= 65_535 ? port : null;
  } catch {
    return null;
  }
}

export function withP2PLoopbackFetchHeader(
  baseFetch: typeof fetch,
  resolveToken: (url: string) => string | null,
): typeof fetch {
  return (input, init) => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const token = resolveToken(rawUrl);
    if (token === null || token.length === 0) {
      return baseFetch(input, init);
    }
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    headers.set(P2P_LOOPBACK_TOKEN_HEADER, token);
    return baseFetch(input, { ...init, headers });
  };
}

export function appendP2PLoopbackTokenToSocketUrl(
  socketUrl: string,
  token: string | null,
): string {
  if (token === null || token.length === 0) {
    return socketUrl;
  }
  try {
    const parsed = new URL(socketUrl);
    if (parsed.hostname !== P2P_LOOPBACK_HOST) {
      return socketUrl;
    }
    parsed.searchParams.set(P2P_LOOPBACK_TOKEN_QUERY, token);
    return parsed.toString();
  } catch {
    return socketUrl;
  }
}

export class MobileP2PTunnelController {
  private readonly bridge: BbHolepunchP2pBridge;
  private readonly suspendGraceMs: number;
  private readonly onTunnelClosed:
    | ((serverPublicKey: string, reason?: string) => void)
    | undefined;
  private readonly onNetworkChanged: (() => void) | undefined;

  private readonly activeByPeer = new Map<string, ActiveP2PTunnel>();
  private readonly peerByTunnelId = new Map<number, string>();
  private readonly inflightByPeer = new Map<string, PendingStartEntry>();
  private readonly eventSubscription: { remove(): void };
  private appStateSubscription: { remove(): void } | null = null;
  private backgroundTimer: ReturnType<typeof setTimeout> | null = null;
  private warmedUp = false;
  private suspended = false;
  private disposed = false;

  constructor(deps: MobileP2PTunnelControllerDeps) {
    this.bridge = deps.bridge;
    this.suspendGraceMs = deps.suspendGraceMs ?? BACKGROUND_SUSPEND_GRACE_MS;
    this.onTunnelClosed = deps.onTunnelClosed;
    this.onNetworkChanged = deps.onNetworkChanged;

    this.eventSubscription = this.bridge.onTunnelEvent((event) => {
      this.handleNativeEvent(event);
    });

    if (deps.appState !== undefined) {
      this.attachAppState(deps.appState);
    }
  }

  get isSuspended(): boolean {
    return this.suspended;
  }

  isAvailable(): boolean {
    return !this.disposed && this.bridge.isAvailable();
  }

  warmup(): void {
    if (this.disposed || this.warmedUp || !this.bridge.isAvailable()) {
      return;
    }
    this.warmedUp = true;
    this.bridge.warmup();
  }

  getActiveTunnel(serverPublicKey: string): ActiveP2PTunnel | null {
    return this.activeByPeer.get(serverPublicKey) ?? null;
  }

  getLoopbackTokenForUrl(rawUrl: string): string | null {
    const port = parseLoopbackPort(rawUrl);
    if (port === null) return null;
    for (const active of this.activeByPeer.values()) {
      if (active.localPort === port && active.loopbackToken.length > 0) {
        return active.loopbackToken;
      }
    }
    return null;
  }

  ensureTunnel(options: EnsureP2PTunnelOptions): Promise<ActiveP2PTunnel> {
    if (this.disposed) {
      return Promise.reject(
        new Error("MobileP2PTunnelController has been disposed."),
      );
    }
    if (!this.bridge.isAvailable()) {
      return Promise.reject(
        new Error("Holepunch P2P transport is unavailable on this device."),
      );
    }

    const { serverPublicKey, pairingSecret, deviceName, timeoutMs } = options;
    const hasPairingSecret =
      typeof pairingSecret === "string" && pairingSecret.length > 0;

    if (!hasPairingSecret) {
      const existing = this.activeByPeer.get(serverPublicKey);
      if (existing !== undefined) {
        return Promise.resolve(existing);
      }
    } else {
      this.stopTunnelForPeer(serverPublicKey);
    }

    const inflight = this.inflightByPeer.get(serverPublicKey);
    if (
      inflight !== undefined &&
      !inflight.cancelled &&
      inflight.withPairingSecret === hasPairingSecret
    ) {
      return inflight.promise;
    }

    this.clearBackgroundTimer();
    if (this.suspended) {
      this.suspended = false;
      this.bridge.resume();
    }
    this.warmup();

    const localPort =
      options.localPort ?? deterministicP2PLocalPort(serverPublicKey);

    const pendingEntry: PendingStartEntry = {
      promise: Promise.resolve() as unknown as Promise<ActiveP2PTunnel>,
      withPairingSecret: hasPairingSecret,
      cancelled: false,
    };

    const startPromise: Promise<ActiveP2PTunnel> = this.bridge
      .startTunnel({
        serverPublicKey,
        localPort,
        ...(hasPairingSecret ? { pairingSecret } : {}),
        ...(deviceName !== undefined ? { deviceName } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      })
      .then((started: StartedP2PTunnel) => {
        if (this.disposed || pendingEntry.cancelled) {
          this.bridge.stopTunnel(started.tunnelId);
          throw new Error("MobileP2PTunnelController cancelled start.");
        }
        const active: ActiveP2PTunnel = {
          tunnelId: started.tunnelId,
          serverPublicKey,
          localPort: started.port,
          localBaseUrl: p2pLoopbackUrl(started.port),
          clientPublicKey: started.clientPublicKey,
          deviceId: started.deviceId,
          loopbackToken: started.loopbackToken,
          status: "ready",
        };
        const previous = this.activeByPeer.get(serverPublicKey);
        if (previous !== undefined && previous.tunnelId !== started.tunnelId) {
          this.peerByTunnelId.delete(previous.tunnelId);
          this.bridge.stopTunnel(previous.tunnelId);
        }
        this.activeByPeer.set(serverPublicKey, active);
        this.peerByTunnelId.set(started.tunnelId, serverPublicKey);
        return active;
      })
      .finally(() => {
        const current = this.inflightByPeer.get(serverPublicKey);
        if (current === pendingEntry) {
          this.inflightByPeer.delete(serverPublicKey);
        }
      });

    pendingEntry.promise = startPromise;
    this.inflightByPeer.set(serverPublicKey, pendingEntry);
    return startPromise;
  }

  stopTunnelForPeer(serverPublicKey: string): void {
    const inflight = this.inflightByPeer.get(serverPublicKey);
    if (inflight !== undefined) {
      inflight.cancelled = true;
      this.inflightByPeer.delete(serverPublicKey);
    }
    const active = this.activeByPeer.get(serverPublicKey);
    if (active === undefined) {
      return;
    }
    this.activeByPeer.delete(serverPublicKey);
    this.peerByTunnelId.delete(active.tunnelId);
    this.bridge.stopTunnel(active.tunnelId);
  }

  stopAllTunnels(): void {
    for (const entry of this.inflightByPeer.values()) {
      entry.cancelled = true;
    }
    this.inflightByPeer.clear();
    for (const active of Array.from(this.activeByPeer.values())) {
      this.bridge.stopTunnel(active.tunnelId);
    }
    this.activeByPeer.clear();
    this.peerByTunnelId.clear();
  }

  suspend(): void {
    if (this.disposed || this.suspended) return;
    this.clearBackgroundTimer();
    this.suspended = true;
    this.bridge.suspend();
  }

  resume(): void {
    if (this.disposed) return;
    this.clearBackgroundTimer();
    const wasSuspended = this.suspended;
    this.suspended = false;
    if (wasSuspended || this.warmedUp) {
      this.bridge.resume();
    }
  }

  networkChanged(): void {
    if (this.disposed || !this.bridge.isAvailable()) return;
    this.bridge.networkChanged();
    this.onNetworkChanged?.();
  }

  attachAppState(appState: AppStateLike): () => void {
    this.appStateSubscription?.remove();
    const subscription = appState.addEventListener("change", (state) => {
      if (this.disposed) return;
      if (state === "background") {
        this.scheduleBackgroundSuspend();
      } else if (state === "active") {
        this.clearBackgroundTimer();
        if (this.suspended) {
          this.suspended = false;
          this.bridge.resume();
        }
      }
    });
    this.appStateSubscription = subscription;
    return () => {
      subscription.remove();
      if (this.appStateSubscription === subscription) {
        this.appStateSubscription = null;
      }
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearBackgroundTimer();
    this.appStateSubscription?.remove();
    this.appStateSubscription = null;
    this.eventSubscription.remove();
    this.stopAllTunnels();
  }

  private scheduleBackgroundSuspend(): void {
    if (this.disposed || this.suspended || this.backgroundTimer !== null) {
      return;
    }
    if (!this.warmedUp && this.activeByPeer.size === 0) {
      return;
    }
    this.backgroundTimer = setTimeout(() => {
      this.backgroundTimer = null;
      if (!this.disposed && !this.suspended) {
        this.suspended = true;
        this.bridge.suspend();
      }
    }, this.suspendGraceMs);
  }

  private clearBackgroundTimer(): void {
    if (this.backgroundTimer !== null) {
      clearTimeout(this.backgroundTimer);
      this.backgroundTimer = null;
    }
  }

  private handleNativeEvent(event: P2PTunnelEvent): void {
    if (this.disposed) return;
    if (event.type === "network-changed") {
      this.onNetworkChanged?.();
      return;
    }
    if (event.tunnelId === 0 && event.type === "error" && event.fatal) {
      this.warmedUp = false;
      this.suspended = false;
      const evicted = Array.from(this.activeByPeer.keys());
      this.activeByPeer.clear();
      this.peerByTunnelId.clear();
      for (const peerKey of evicted) {
        this.onTunnelClosed?.(peerKey, event.message ?? event.code);
      }
      return;
    }
    if (
      event.type === "ready" &&
      typeof event.port === "number" &&
      event.port > 0
    ) {
      const peerKey = this.peerByTunnelId.get(event.tunnelId);
      if (peerKey !== undefined) {
        const existing = this.activeByPeer.get(peerKey);
        if (existing !== undefined) {
          this.activeByPeer.set(peerKey, {
            ...existing,
            localPort: event.port,
            localBaseUrl: p2pLoopbackUrl(event.port),
            clientPublicKey: event.clientPublicKey ?? existing.clientPublicKey,
            deviceId: event.deviceId ?? existing.deviceId,
            loopbackToken: event.loopbackToken ?? existing.loopbackToken,
            status: "ready",
          });
        }
      }
      return;
    }
    if (
      event.type === "error" ||
      (event.type === "status" && event.status === "closed")
    ) {
      const peerKey = this.peerByTunnelId.get(event.tunnelId);
      if (peerKey !== undefined) {
        this.peerByTunnelId.delete(event.tunnelId);
        const active = this.activeByPeer.get(peerKey);
        if (active?.tunnelId === event.tunnelId) {
          this.activeByPeer.delete(peerKey);
          this.onTunnelClosed?.(peerKey, event.reason ?? event.message);
        }
      }
    }
  }
}

export function createMobileP2PTunnelController(
  deps: MobileP2PTunnelControllerDeps,
): MobileP2PTunnelController {
  return new MobileP2PTunnelController(deps);
}

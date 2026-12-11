import type { AppStateLike } from "../realtime/app-state";
import {
  deterministicP2PLocalPort,
  p2pLoopbackUrl,
} from "./deterministic-port";
import type {
  BbHolepunchP2pBridge,
  P2PTunnelEvent,
  StartedP2PTunnel,
} from "./bridge-types";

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

    const startPromise: Promise<ActiveP2PTunnel> = this.bridge
      .startTunnel({
        serverPublicKey,
        localPort,
        ...(hasPairingSecret ? { pairingSecret } : {}),
        ...(deviceName !== undefined ? { deviceName } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      })
      .then((started: StartedP2PTunnel) => {
        if (this.disposed) {
          this.bridge.stopTunnel(started.tunnelId);
          throw new Error("MobileP2PTunnelController disposed during start.");
        }
        const active: ActiveP2PTunnel = {
          tunnelId: started.tunnelId,
          serverPublicKey,
          localPort: started.port,
          localBaseUrl: p2pLoopbackUrl(started.port),
          clientPublicKey: started.clientPublicKey,
          deviceId: started.deviceId,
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
        if (current?.promise === startPromise) {
          this.inflightByPeer.delete(serverPublicKey);
        }
      });

    this.inflightByPeer.set(serverPublicKey, {
      promise: startPromise,
      withPairingSecret: hasPairingSecret,
    });
    return startPromise;
  }

  stopTunnelForPeer(serverPublicKey: string): void {
    const active = this.activeByPeer.get(serverPublicKey);
    if (active === undefined) {
      return;
    }
    this.activeByPeer.delete(serverPublicKey);
    this.peerByTunnelId.delete(active.tunnelId);
    this.bridge.stopTunnel(active.tunnelId);
  }

  stopAllTunnels(): void {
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
    this.inflightByPeer.clear();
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

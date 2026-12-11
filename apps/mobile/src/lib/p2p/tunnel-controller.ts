import {
  createEngineLifecycleCursor,
  evaluateEngineEventOrder,
  type EngineLifecycleCursor,
} from "../../../modules/bb-holepunch-p2p/client";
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
export const MAX_BACKGROUND_SUSPEND_GRACE_MS = 86_400_000;
const MAX_LOOPBACK_REDIRECTS = 10;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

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
  workletGeneration?: number;
}

export interface P2PTunnelClosedEvent {
  serverPublicKey: string;
  tunnelId: number;
  reason?: string;
  fatal?: boolean;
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
  initialWorkletGeneration: number;
  failedMaxGeneration: number;
}

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : null;
}

function parseLoopbackPort(
  rawUrl: string,
  allowedProtocols: readonly string[],
): number | null {
  try {
    const parsed = new URL(rawUrl);
    if (!allowedProtocols.includes(parsed.protocol)) return null;
    if (parsed.hostname !== P2P_LOOPBACK_HOST) return null;
    const port = Number(parsed.port);
    return Number.isInteger(port) && port > 0 && port <= 65_535 ? port : null;
  } catch {
    return null;
  }
}

function isHttpLoopbackUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:") return null;
    if (parsed.hostname !== P2P_LOOPBACK_HOST) return null;
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port <= 0 || port > 65_535) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function withP2PLoopbackFetchHeader(
  baseFetch: typeof fetch,
  resolveToken: (url: string) => string | null,
): typeof fetch {
  return async (input, init) => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const parsedInitial = isHttpLoopbackUrl(rawUrl);
    const token = parsedInitial !== null ? resolveToken(rawUrl) : null;
    if (parsedInitial === null || token === null || token.length === 0) {
      return baseFetch(input, init);
    }

    const baseHeaders = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    baseHeaders.set(P2P_LOOPBACK_TOKEN_HEADER, token);

    const requestedRedirect = init?.redirect ?? "follow";
    if (requestedRedirect !== "follow") {
      return baseFetch(input, { ...init, headers: baseHeaders });
    }

    let currentInput: Parameters<typeof fetch>[0] = input;
    let currentUrl = parsedInitial;
    let currentOrigin = parsedInitial.origin;
    let currentInit: RequestInit = {
      ...init,
      headers: baseHeaders,
      redirect: "manual",
    };

    for (let hop = 0; hop <= MAX_LOOPBACK_REDIRECTS; hop += 1) {
      const response = await baseFetch(currentInput, currentInit);
      if (!REDIRECT_STATUSES.has(response.status)) {
        return response;
      }
      const location = response.headers.get("location");
      if (location === null || location.length === 0) {
        return response;
      }
      if (hop === MAX_LOOPBACK_REDIRECTS) {
        throw new Error("Too many redirects");
      }

      const nextUrl = new URL(location, currentUrl);
      const nextHeaders = new Headers(currentInit.headers);
      const sameOrigin = nextUrl.origin === currentOrigin;
      const nextToken =
        sameOrigin && isHttpLoopbackUrl(nextUrl.href) !== null
          ? resolveToken(nextUrl.href)
          : null;
      if (nextToken !== null && nextToken.length > 0) {
        nextHeaders.set(P2P_LOOPBACK_TOKEN_HEADER, nextToken);
      } else {
        nextHeaders.delete(P2P_LOOPBACK_TOKEN_HEADER);
      }

      const prevMethod = (
        currentInit.method ??
        (currentInput instanceof Request ? currentInput.method : "GET")
      ).toUpperCase();
      const switchToGet =
        response.status === 303 ||
        ((response.status === 301 || response.status === 302) &&
          prevMethod === "POST");

      const nextInit: RequestInit = {
        ...currentInit,
        headers: nextHeaders,
        redirect: sameOrigin ? "manual" : "follow",
        ...(switchToGet ? { method: "GET", body: undefined } : {}),
      };
      if (switchToGet) {
        nextHeaders.delete("content-length");
        nextHeaders.delete("content-type");
      }

      if (!sameOrigin) {
        return baseFetch(nextUrl.href, nextInit);
      }

      currentInput = nextUrl.href;
      currentUrl = nextUrl;
      currentOrigin = nextUrl.origin;
      currentInit = nextInit;
    }

    throw new Error("Too many redirects");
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
    if (
      (parsed.protocol !== "ws:" && parsed.protocol !== "http:") ||
      parsed.hostname !== P2P_LOOPBACK_HOST
    ) {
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
  private readonly onTunnelClosedCallback:
    | ((serverPublicKey: string, reason?: string) => void)
    | undefined;
  private readonly onNetworkChanged: (() => void) | undefined;
  private readonly tunnelClosedListeners = new Set<
    (event: P2PTunnelClosedEvent) => void
  >();

  private readonly activeByPeer = new Map<string, ActiveP2PTunnel>();
  private readonly peerByTunnelId = new Map<number, string>();
  private readonly inflightByPeer = new Map<string, PendingStartEntry>();
  private readonly eventSubscription: { remove(): void };
  private appStateSubscription: { remove(): void } | null = null;
  private backgroundTimer: ReturnType<typeof setTimeout> | null = null;
  private nativeGraceSynced = false;
  private readonly engineCursor: EngineLifecycleCursor =
    createEngineLifecycleCursor();
  private warmedUp = false;
  private suspended = false;
  private disposed = false;

  constructor(deps: MobileP2PTunnelControllerDeps) {
    this.bridge = deps.bridge;
    const graceMs = deps.suspendGraceMs ?? BACKGROUND_SUSPEND_GRACE_MS;
    if (
      !Number.isInteger(graceMs) ||
      graceMs < 0 ||
      graceMs > MAX_BACKGROUND_SUSPEND_GRACE_MS
    ) {
      throw new RangeError(
        `suspendGraceMs must be an integer in range 0..${MAX_BACKGROUND_SUSPEND_GRACE_MS}.`,
      );
    }
    this.suspendGraceMs = graceMs;
    this.onTunnelClosedCallback = deps.onTunnelClosed;
    this.onNetworkChanged = deps.onNetworkChanged;

    this.syncNativeBackgroundSuspendGrace();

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
    this.syncNativeBackgroundSuspendGrace();
    this.warmedUp = true;
    this.bridge.warmup();
  }

  onTunnelClosed(listener: (event: P2PTunnelClosedEvent) => void): () => void {
    this.tunnelClosedListeners.add(listener);
    return () => {
      this.tunnelClosedListeners.delete(listener);
    };
  }

  getActiveTunnel(serverPublicKey: string): ActiveP2PTunnel | null {
    return this.activeByPeer.get(serverPublicKey) ?? null;
  }

  getLoopbackTokenForUrl(rawUrl: string): string | null {
    const port = parseLoopbackPort(rawUrl, ["http:", "ws:"]);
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

    if (!this.isBackgroundSuspendManagedNatively()) {
      this.clearBackgroundTimer();
      if (this.suspended) {
        this.suspended = false;
        this.bridge.resume();
      }
    }
    this.warmup();

    const localPort =
      options.localPort ?? deterministicP2PLocalPort(serverPublicKey);

    const pendingEntry: PendingStartEntry = {
      promise: Promise.resolve() as unknown as Promise<ActiveP2PTunnel>,
      withPairingSecret: hasPairingSecret,
      cancelled: false,
      initialWorkletGeneration: this.engineCursor.workletGeneration,
      failedMaxGeneration: 0,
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
        const startedGen = positiveInt(started.workletGeneration);
        if (
          startedGen !== null &&
          startedGen > this.engineCursor.workletGeneration
        ) {
          this.engineCursor.workletGeneration = startedGen;
        }
        const effectiveGen =
          startedGen ??
          (pendingEntry.initialWorkletGeneration > 0
            ? pendingEntry.initialWorkletGeneration
            : this.engineCursor.workletGeneration > 0
              ? this.engineCursor.workletGeneration
              : undefined);
        const failedByFatal =
          pendingEntry.failedMaxGeneration > 0 &&
          (effectiveGen === undefined ||
            effectiveGen <= pendingEntry.failedMaxGeneration);
        if (this.disposed || pendingEntry.cancelled || failedByFatal) {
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
          ...(effectiveGen !== undefined
            ? { workletGeneration: effectiveGen }
            : {}),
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

  stopTunnelById(serverPublicKey: string, tunnelId: number): void {
    const active = this.activeByPeer.get(serverPublicKey);
    if (active !== undefined && active.tunnelId === tunnelId) {
      this.activeByPeer.delete(serverPublicKey);
      this.peerByTunnelId.delete(tunnelId);
      this.bridge.stopTunnel(tunnelId);
      return;
    }
    const mappedPeer = this.peerByTunnelId.get(tunnelId);
    if (mappedPeer === serverPublicKey) {
      this.peerByTunnelId.delete(tunnelId);
      this.bridge.stopTunnel(tunnelId);
    }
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
        if (!this.isBackgroundSuspendManagedNatively()) {
          this.clearBackgroundTimer();
          if (this.suspended) {
            this.suspended = false;
            this.bridge.resume();
          }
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
    this.tunnelClosedListeners.clear();
    this.stopAllTunnels();
  }

  private emitTunnelClosed(event: P2PTunnelClosedEvent): void {
    this.onTunnelClosedCallback?.(event.serverPublicKey, event.reason);
    for (const listener of Array.from(this.tunnelClosedListeners)) {
      listener(event);
    }
  }

  private isBackgroundSuspendManagedNatively(): boolean {
    return this.bridge.handlesBackgroundSuspendNatively === true;
  }

  private syncNativeBackgroundSuspendGrace(): void {
    if (this.nativeGraceSynced || !this.isBackgroundSuspendManagedNatively()) {
      return;
    }
    this.bridge.setBackgroundSuspendGraceMs?.(this.suspendGraceMs);
    this.nativeGraceSynced = true;
  }

  private scheduleBackgroundSuspend(): void {
    if (
      this.disposed ||
      this.suspended ||
      this.backgroundTimer !== null ||
      this.isBackgroundSuspendManagedNatively()
    ) {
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
      const fatalGen = positiveInt(event.workletGeneration);
      const fatalSeq = positiveInt(event.lifecycleSeq);
      if (fatalGen === null && this.engineCursor.workletGeneration > 0) {
        return;
      }
      const affectsCurrentGen =
        fatalGen === null || fatalGen >= this.engineCursor.workletGeneration;
      if (affectsCurrentGen) {
        if (
          fatalGen !== null &&
          fatalGen > this.engineCursor.workletGeneration
        ) {
          this.engineCursor.workletGeneration = fatalGen;
        }
        if (fatalSeq !== null && fatalSeq > this.engineCursor.lifecycleSeq) {
          this.engineCursor.lifecycleSeq = fatalSeq;
        }
        this.clearBackgroundTimer();
        this.warmedUp = false;
        this.suspended = false;
      }
      if (fatalGen === null) {
        for (const entry of this.inflightByPeer.values()) {
          entry.cancelled = true;
        }
        this.inflightByPeer.clear();
      } else {
        for (const entry of this.inflightByPeer.values()) {
          if (fatalGen > entry.failedMaxGeneration) {
            entry.failedMaxGeneration = fatalGen;
          }
        }
      }
      const evicted: ActiveP2PTunnel[] = [];
      for (const [peerKey, active] of Array.from(this.activeByPeer.entries())) {
        const activeGen = positiveInt(active.workletGeneration) ?? 0;
        if (fatalGen === null || activeGen <= fatalGen) {
          this.activeByPeer.delete(peerKey);
          if (this.peerByTunnelId.get(active.tunnelId) === peerKey) {
            this.peerByTunnelId.delete(active.tunnelId);
          }
          evicted.push(active);
        }
      }
      const reason = event.message ?? event.code;
      for (const active of evicted) {
        this.emitTunnelClosed({
          serverPublicKey: active.serverPublicKey,
          tunnelId: active.tunnelId,
          ...(reason === undefined ? {} : { reason }),
          fatal: true,
        });
      }
      return;
    }
    const order = evaluateEngineEventOrder(this.engineCursor, event);
    if (order === "stale") {
      return;
    }
    if (
      event.tunnelId === 0 &&
      event.type === "status" &&
      this.isBackgroundSuspendManagedNatively()
    ) {
      if (event.status === "suspended") {
        this.clearBackgroundTimer();
        this.suspended = true;
      } else if (
        event.status === "active" ||
        event.status === "reconnecting" ||
        event.status === "ready"
      ) {
        this.suspended = false;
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
          const readyGen = positiveInt(event.workletGeneration);
          this.activeByPeer.set(peerKey, {
            ...existing,
            localPort: event.port,
            localBaseUrl: p2pLoopbackUrl(event.port),
            clientPublicKey: event.clientPublicKey ?? existing.clientPublicKey,
            deviceId: event.deviceId ?? existing.deviceId,
            loopbackToken: event.loopbackToken ?? existing.loopbackToken,
            status: "ready",
            ...(readyGen !== null ? { workletGeneration: readyGen } : {}),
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
          const reason = event.reason ?? event.message;
          this.emitTunnelClosed({
            serverPublicKey: peerKey,
            tunnelId: event.tunnelId,
            ...(reason === undefined ? {} : { reason }),
            ...(event.fatal === undefined ? {} : { fatal: event.fatal }),
          });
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

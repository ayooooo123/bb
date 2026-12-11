export type P2PTunnelStatus =
  | "connecting"
  | "ready"
  | "active"
  | "reconnecting"
  | "suspended"
  | "closed"
  | "error";

export const MAX_BACKGROUND_SUSPEND_GRACE_MS = 86_400_000;

export interface P2PTunnelEvent {
  type: "ready" | "status" | "error" | "worklet-ready" | "network-changed";
  tunnelId: number;
  status: P2PTunnelStatus;
  lifecycleSeq?: number;
  workletGeneration?: number;
  port?: number;
  clientPublicKey?: string;
  deviceId?: string;
  loopbackToken?: string;
  reason?: string;
  message?: string;
  code?: string;
  fatal?: boolean;
}

export interface EngineLifecycleCursor {
  workletGeneration: number;
  lifecycleSeq: number;
}

export function createEngineLifecycleCursor(): EngineLifecycleCursor {
  return { workletGeneration: 0, lifecycleSeq: 0 };
}

export function evaluateEngineEventOrder(
  cursor: EngineLifecycleCursor,
  event: P2PTunnelEvent,
): "accept" | "stale" {
  if (event.type === "network-changed") {
    return "accept";
  }

  const hasGen =
    typeof event.workletGeneration === "number" &&
    Number.isInteger(event.workletGeneration) &&
    event.workletGeneration > 0;
  const hasSeq =
    typeof event.lifecycleSeq === "number" &&
    Number.isInteger(event.lifecycleSeq) &&
    event.lifecycleSeq > 0;

  if (hasGen) {
    const gen = event.workletGeneration as number;
    if (gen < cursor.workletGeneration) {
      return "stale";
    }
    if (gen > cursor.workletGeneration) {
      cursor.workletGeneration = gen;
    }
  } else if (cursor.workletGeneration > 0 && event.tunnelId === 0) {
    return "stale";
  }

  if (event.tunnelId === 0 && event.type === "status") {
    if (!hasSeq) {
      return "stale";
    }
    const seq = event.lifecycleSeq as number;
    if (seq <= cursor.lifecycleSeq) {
      return "stale";
    }
    cursor.lifecycleSeq = seq;
    return "accept";
  }

  if (event.tunnelId === 0 && event.type === "error" && event.fatal) {
    if (hasSeq) {
      const seq = event.lifecycleSeq as number;
      if (seq <= cursor.lifecycleSeq) {
        return "stale";
      }
      cursor.lifecycleSeq = seq;
    }
    return "accept";
  }

  if (hasSeq) {
    const seq = event.lifecycleSeq as number;
    if (seq > cursor.lifecycleSeq) {
      cursor.lifecycleSeq = seq;
    }
  }
  return "accept";
}

export interface StartP2PTunnelInput {
  serverPublicKey: string;
  pairingSecret?: string;
  localPort: number;
  deviceName?: string;
  timeoutMs?: number;
}

export interface StartedP2PTunnel {
  tunnelId: number;
  port: number;
  status: "ready";
  clientPublicKey: string;
  deviceId: string;
  loopbackToken: string;
  workletGeneration?: number;
}

export interface NativeStartTunnelAck {
  workletGeneration?: number;
  deferred?: boolean;
  lifecycleSeq?: number;
}

export interface NativeBbHolepunchP2pModule {
  readonly handlesBackgroundSuspendNatively?: boolean;
  isAvailable(): boolean;
  warmup(): void;
  startTunnel(
    tunnelId: number,
    serverPublicKey: string,
    pairingSecret: string | null,
    localPort: number,
    deviceName: string | null,
  ): NativeStartTunnelAck | void;
  stopTunnel(tunnelId: number): void;
  suspend(): void;
  resume(): void;
  networkChanged(): void;
  setRelayThrough(relayKey: string | null): void;
  setBackgroundSuspendGraceMs?(graceMs: number): void;
  addListener(
    eventName: "onTunnelEvent",
    listener: (event: P2PTunnelEvent) => void,
  ): { remove(): void };
}

const DEFAULT_START_TIMEOUT_MS = 20_000;

export class BbHolepunchP2pTunnelError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "BbHolepunchP2pTunnelError";
    this.code = code;
  }
}

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : null;
}

interface PendingTunnelStart {
  tunnelId: number;
  pauseTimer(lifecycleSeq: number | null): void;
  resumeTimer(lifecycleSeq: number | null, force?: boolean): void;
  handleEvent(event: P2PTunnelEvent): void;
}

export interface BbHolepunchP2pClient {
  isAvailable(): boolean;
  handlesBackgroundSuspendNatively(): boolean;
  setBackgroundSuspendGraceMs(graceMs: number): void;
  warmup(): void;
  onTunnelEvent(listener: (event: P2PTunnelEvent) => void): {
    remove(): void;
  };
  startTunnel(input: StartP2PTunnelInput): Promise<StartedP2PTunnel>;
  stopTunnel(tunnelId: number): void;
  suspend(): void;
  resume(): void;
  networkChanged(): void;
  setRelayThrough(relayKey: string | null): void;
  dispose(): void;
}

export function createBbHolepunchP2pClient(
  native: NativeBbHolepunchP2pModule | null,
): BbHolepunchP2pClient {
  let nextTunnelId = 1;
  const cursor = createEngineLifecycleCursor();
  let engineSuspended = false;
  const listeners = new Set<(event: P2PTunnelEvent) => void>();
  const pendingStarts = new Set<PendingTunnelStart>();
  let nativeSubscription: { remove(): void } | null = null;

  const isNativeBackgroundManaged = (): boolean =>
    native?.handlesBackgroundSuspendNatively === true && native.isAvailable();

  const updateEngineSuspended = (
    nextSuspended: boolean,
    lifecycleSeq: number | null,
    force = false,
  ): void => {
    engineSuspended = nextSuspended;
    for (const pending of Array.from(pendingStarts)) {
      if (nextSuspended) {
        pending.pauseTimer(lifecycleSeq);
      } else {
        pending.resumeTimer(lifecycleSeq, force);
      }
    }
  };

  const handleNativeDispatch = (event: P2PTunnelEvent): void => {
    if (event.tunnelId === 0 && event.type === "error" && event.fatal) {
      const fatalGen = positiveInt(event.workletGeneration);
      const fatalSeq = positiveInt(event.lifecycleSeq);
      if (fatalGen === null && cursor.workletGeneration > 0) {
        return;
      }
      const affectsCurrentGen =
        fatalGen === null || fatalGen >= cursor.workletGeneration;
      if (affectsCurrentGen) {
        if (fatalGen !== null && fatalGen > cursor.workletGeneration) {
          cursor.workletGeneration = fatalGen;
        }
        if (fatalSeq !== null && fatalSeq > cursor.lifecycleSeq) {
          cursor.lifecycleSeq = fatalSeq;
        }
        updateEngineSuspended(false, fatalSeq, true);
      }
      for (const pending of Array.from(pendingStarts)) {
        pending.handleEvent(event);
      }
      for (const listener of Array.from(listeners)) {
        listener(event);
      }
      return;
    }

    const order = evaluateEngineEventOrder(cursor, event);
    if (order === "stale") {
      return;
    }
    if (event.tunnelId === 0 && event.type === "status") {
      const eventSeq = positiveInt(event.lifecycleSeq);
      if (event.status === "suspended") {
        updateEngineSuspended(true, eventSeq);
      } else if (
        event.status === "active" ||
        event.status === "reconnecting" ||
        event.status === "ready"
      ) {
        updateEngineSuspended(false, eventSeq);
      }
    }

    for (const pending of Array.from(pendingStarts)) {
      pending.handleEvent(event);
    }
    for (const listener of Array.from(listeners)) {
      listener(event);
    }
  };

  const ensureNativeSubscribed = (): void => {
    if (native === null || nativeSubscription !== null) return;
    nativeSubscription = native.addListener(
      "onTunnelEvent",
      handleNativeDispatch,
    );
  };

  return {
    isAvailable(): boolean {
      return native?.isAvailable() ?? false;
    },

    handlesBackgroundSuspendNatively(): boolean {
      return isNativeBackgroundManaged();
    },

    setBackgroundSuspendGraceMs(graceMs: number): void {
      if (
        !Number.isInteger(graceMs) ||
        graceMs < 0 ||
        graceMs > MAX_BACKGROUND_SUSPEND_GRACE_MS
      ) {
        throw new RangeError(
          `backgroundSuspendGraceMs must be an integer in range 0..${MAX_BACKGROUND_SUSPEND_GRACE_MS}.`,
        );
      }
      if (isNativeBackgroundManaged()) {
        native?.setBackgroundSuspendGraceMs?.(graceMs);
      }
    },

    warmup(): void {
      ensureNativeSubscribed();
      native?.warmup();
    },

    onTunnelEvent(listener: (event: P2PTunnelEvent) => void): {
      remove(): void;
    } {
      if (native === null) {
        return { remove() {} };
      }
      ensureNativeSubscribed();
      listeners.add(listener);
      return {
        remove() {
          listeners.delete(listener);
        },
      };
    },

    startTunnel(input: StartP2PTunnelInput): Promise<StartedP2PTunnel> {
      if (native === null || !native.isAvailable()) {
        return Promise.reject(
          new BbHolepunchP2pTunnelError(
            "unavailable",
            "Holepunch P2P native module is not available on this device.",
          ),
        );
      }

      ensureNativeSubscribed();
      const tunnelId = nextTunnelId;
      nextTunnelId += 1;
      const timeoutMs = input.timeoutMs ?? DEFAULT_START_TIMEOUT_MS;

      return new Promise<StartedP2PTunnel>((resolve, reject) => {
        let settled = false;
        let boundWorkletGeneration = cursor.workletGeneration;
        let deferred = engineSuspended;
        let deferMinLifecycleSeq = cursor.lifecycleSeq;
        let requiresDialOrSuspendWatermark = false;
        let remainingTimeoutMs = timeoutMs;
        let deadlineAt: number | null = null;
        let timer: ReturnType<typeof setTimeout> | null = null;

        const clearPendingTimer = (): void => {
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          deadlineAt = null;
        };

        const cleanup = (): void => {
          clearPendingTimer();
          pendingStarts.delete(pendingEntry);
        };

        const finishResolve = (result: StartedP2PTunnel): void => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(result);
        };

        const finishReject = (error: Error): void => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        };

        const onTimeout = (): void => {
          timer = null;
          deadlineAt = null;
          if (settled || deferred) return;
          try {
            native.stopTunnel(tunnelId);
          } catch {
            void 0;
          }
          finishReject(
            new BbHolepunchP2pTunnelError(
              "timeout",
              `Timed out starting Holepunch P2P tunnel (${timeoutMs}ms).`,
            ),
          );
        };

        const armTimer = (): void => {
          if (settled || deferred || timer !== null) return;
          const delay = Math.max(0, remainingTimeoutMs);
          deadlineAt = Date.now() + delay;
          timer = setTimeout(onTimeout, delay);
        };

        const pauseTimer = (lifecycleSeq: number | null): void => {
          deferred = true;
          if (lifecycleSeq !== null) {
            if (lifecycleSeq > deferMinLifecycleSeq) {
              deferMinLifecycleSeq = lifecycleSeq;
            }
            requiresDialOrSuspendWatermark = false;
          }
          if (timer === null) return;
          clearTimeout(timer);
          timer = null;
          if (deadlineAt !== null) {
            remainingTimeoutMs = Math.max(1, deadlineAt - Date.now());
            deadlineAt = null;
          }
        };

        const resumeTimer = (
          lifecycleSeq: number | null,
          force = false,
        ): void => {
          if (!force && deferred) {
            if (requiresDialOrSuspendWatermark) {
              return;
            }
            if (
              deferMinLifecycleSeq > 0 &&
              (lifecycleSeq === null || lifecycleSeq <= deferMinLifecycleSeq)
            ) {
              return;
            }
          }
          requiresDialOrSuspendWatermark = false;
          deferred = false;
          armTimer();
        };

        const pendingEntry: PendingTunnelStart = {
          tunnelId,
          pauseTimer,
          resumeTimer,
          handleEvent(event: P2PTunnelEvent) {
            if (event.tunnelId === 0 && event.type === "error" && event.fatal) {
              const fatalGen = positiveInt(event.workletGeneration);
              if (
                fatalGen !== null &&
                boundWorkletGeneration > 0 &&
                boundWorkletGeneration > fatalGen
              ) {
                return;
              }
              finishReject(
                new BbHolepunchP2pTunnelError(
                  event.code ?? "worklet_fatal",
                  event.message ?? "Holepunch P2P worklet terminated.",
                ),
              );
              return;
            }
            if (event.tunnelId !== tunnelId) return;
            const eventGen = positiveInt(event.workletGeneration);
            if (
              eventGen !== null &&
              boundWorkletGeneration > 0 &&
              eventGen !== boundWorkletGeneration
            ) {
              return;
            }
            if (event.type === "status") {
              if (event.status === "suspended") {
                pauseTimer(positiveInt(event.lifecycleSeq));
                return;
              }
              if (
                event.status === "connecting" ||
                event.status === "reconnecting"
              ) {
                resumeTimer(null, true);
                return;
              }
              if (event.status === "closed") {
                finishReject(
                  new BbHolepunchP2pTunnelError(
                    event.code ?? "tunnel_closed",
                    event.reason ||
                      "Holepunch P2P tunnel closed before becoming ready.",
                  ),
                );
              }
              return;
            }
            if (
              event.type === "ready" &&
              typeof event.port === "number" &&
              event.port > 0
            ) {
              const resolvedGen =
                eventGen ??
                (boundWorkletGeneration > 0 ? boundWorkletGeneration : null);
              finishResolve({
                tunnelId,
                port: event.port,
                status: "ready",
                clientPublicKey: event.clientPublicKey ?? "",
                deviceId: event.deviceId ?? "",
                loopbackToken: event.loopbackToken ?? "",
                ...(resolvedGen !== null
                  ? { workletGeneration: resolvedGen }
                  : {}),
              });
              return;
            }
            if (event.type === "error") {
              finishReject(
                new BbHolepunchP2pTunnelError(
                  event.code ?? "tunnel_error",
                  event.message ?? "Failed to open Holepunch P2P tunnel.",
                ),
              );
            }
          },
        };

        pendingStarts.add(pendingEntry);

        try {
          const ack = native.startTunnel(
            tunnelId,
            input.serverPublicKey,
            input.pairingSecret ?? null,
            input.localPort,
            input.deviceName ?? null,
          );
          if (ack && typeof ack === "object") {
            const prevGen = cursor.workletGeneration;
            const ackGen = positiveInt(ack.workletGeneration);
            const ackSeq = positiveInt(ack.lifecycleSeq);
            if (ackGen !== null) {
              boundWorkletGeneration = ackGen;
              if (ackGen > cursor.workletGeneration) {
                cursor.workletGeneration = ackGen;
              }
            }
            if (typeof ack.deferred === "boolean") {
              deferred = ack.deferred;
              if (ackGen !== null && ackGen > prevGen) {
                engineSuspended = ack.deferred;
              }
              if (ack.deferred) {
                if (ackSeq !== null) {
                  if (ackSeq > deferMinLifecycleSeq) {
                    deferMinLifecycleSeq = ackSeq;
                  }
                  requiresDialOrSuspendWatermark = false;
                } else {
                  requiresDialOrSuspendWatermark = isNativeBackgroundManaged();
                }
              }
            } else if (ackGen !== null && ackGen > prevGen) {
              engineSuspended = false;
              deferred = false;
            }
          }
        } catch (error) {
          finishReject(
            error instanceof Error ? error : new Error(String(error)),
          );
          return;
        }

        if (!settled && !deferred) {
          armTimer();
        }
      });
    },

    stopTunnel(tunnelId: number): void {
      native?.stopTunnel(tunnelId);
    },

    suspend(): void {
      if (!isNativeBackgroundManaged()) {
        updateEngineSuspended(true, null, true);
      }
      native?.suspend();
    },

    resume(): void {
      if (!isNativeBackgroundManaged()) {
        updateEngineSuspended(false, null, true);
      }
      native?.resume();
    },

    networkChanged(): void {
      native?.networkChanged();
    },

    setRelayThrough(relayKey: string | null): void {
      native?.setRelayThrough(relayKey);
    },

    dispose(): void {
      nativeSubscription?.remove();
      nativeSubscription = null;
      listeners.clear();
      for (const pending of Array.from(pendingStarts)) {
        pending.pauseTimer(null);
      }
      pendingStarts.clear();
      engineSuspended = false;
    },
  };
}

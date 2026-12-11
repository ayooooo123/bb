import { requireOptionalNativeModule } from "expo";

export type P2PTunnelStatus =
  | "connecting"
  | "ready"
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
  ): void;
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

export const NativeBbHolepunchP2p =
  requireOptionalNativeModule<NativeBbHolepunchP2pModule>("BbHolepunchP2p");

const DEFAULT_START_TIMEOUT_MS = 20_000;

let nextTunnelId = 1;

export class BbHolepunchP2pTunnelError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "BbHolepunchP2pTunnelError";
    this.code = code;
  }
}

export function isAvailable(): boolean {
  return NativeBbHolepunchP2p?.isAvailable() ?? false;
}

export function handlesBackgroundSuspendNatively(): boolean {
  return (
    NativeBbHolepunchP2p?.handlesBackgroundSuspendNatively === true &&
    NativeBbHolepunchP2p.isAvailable()
  );
}

export function setBackgroundSuspendGraceMs(graceMs: number): void {
  if (
    !Number.isInteger(graceMs) ||
    graceMs < 0 ||
    graceMs > MAX_BACKGROUND_SUSPEND_GRACE_MS
  ) {
    throw new RangeError(
      `backgroundSuspendGraceMs must be an integer in range 0..${MAX_BACKGROUND_SUSPEND_GRACE_MS}.`,
    );
  }
  if (handlesBackgroundSuspendNatively()) {
    NativeBbHolepunchP2p?.setBackgroundSuspendGraceMs?.(graceMs);
  }
}

export function warmup(): void {
  NativeBbHolepunchP2p?.warmup();
}

export function onTunnelEvent(listener: (event: P2PTunnelEvent) => void): {
  remove(): void;
} {
  if (!NativeBbHolepunchP2p) {
    return { remove() {} };
  }
  return NativeBbHolepunchP2p.addListener("onTunnelEvent", listener);
}

export function startTunnel(
  input: StartP2PTunnelInput,
): Promise<StartedP2PTunnel> {
  const native = NativeBbHolepunchP2p;
  if (!native || !native.isAvailable()) {
    return Promise.reject(
      new BbHolepunchP2pTunnelError(
        "unavailable",
        "Holepunch P2P native module is not available on this device.",
      ),
    );
  }

  const tunnelId = nextTunnelId;
  nextTunnelId += 1;
  const timeoutMs = input.timeoutMs ?? DEFAULT_START_TIMEOUT_MS;

  return new Promise<StartedP2PTunnel>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      subscription.remove();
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

    const subscription = native.addListener(
      "onTunnelEvent",
      (event: P2PTunnelEvent) => {
        if (event.tunnelId === 0 && event.type === "error" && event.fatal) {
          finishReject(
            new BbHolepunchP2pTunnelError(
              event.code ?? "worklet_fatal",
              event.message ?? "Holepunch P2P worklet terminated.",
            ),
          );
          return;
        }
        if (event.tunnelId !== tunnelId) return;
        if (
          event.type === "ready" &&
          typeof event.port === "number" &&
          event.port > 0
        ) {
          finishResolve({
            tunnelId,
            port: event.port,
            status: "ready",
            clientPublicKey: event.clientPublicKey ?? "",
            deviceId: event.deviceId ?? "",
            loopbackToken: event.loopbackToken ?? "",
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
          return;
        }
        if (event.type === "status" && event.status === "closed") {
          finishReject(
            new BbHolepunchP2pTunnelError(
              event.code ?? "tunnel_closed",
              event.reason ||
                "Holepunch P2P tunnel closed before becoming ready.",
            ),
          );
        }
      },
    );

    const timer = setTimeout(() => {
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
    }, timeoutMs);

    try {
      native.startTunnel(
        tunnelId,
        input.serverPublicKey,
        input.pairingSecret ?? null,
        input.localPort,
        input.deviceName ?? null,
      );
    } catch (error) {
      finishReject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

export function stopTunnel(tunnelId: number): void {
  NativeBbHolepunchP2p?.stopTunnel(tunnelId);
}

export function suspend(): void {
  NativeBbHolepunchP2p?.suspend();
}

export function resume(): void {
  NativeBbHolepunchP2p?.resume();
}

export function networkChanged(): void {
  NativeBbHolepunchP2p?.networkChanged();
}

export function setRelayThrough(relayKey: string | null): void {
  NativeBbHolepunchP2p?.setRelayThrough(relayKey);
}

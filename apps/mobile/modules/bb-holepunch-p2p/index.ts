import { requireOptionalNativeModule } from "expo";
import {
  BbHolepunchP2pTunnelError,
  MAX_BACKGROUND_SUSPEND_GRACE_MS,
  createBbHolepunchP2pClient,
  createEngineLifecycleCursor,
  evaluateEngineEventOrder,
  type BbHolepunchP2pClient,
  type EngineLifecycleCursor,
  type NativeBbHolepunchP2pModule,
  type NativeStartTunnelAck,
  type P2PTunnelEvent,
  type P2PTunnelStatus,
  type StartP2PTunnelInput,
  type StartedP2PTunnel,
} from "./client";

export {
  BbHolepunchP2pTunnelError,
  MAX_BACKGROUND_SUSPEND_GRACE_MS,
  createBbHolepunchP2pClient,
  createEngineLifecycleCursor,
  evaluateEngineEventOrder,
  type BbHolepunchP2pClient,
  type EngineLifecycleCursor,
  type NativeBbHolepunchP2pModule,
  type NativeStartTunnelAck,
  type P2PTunnelEvent,
  type P2PTunnelStatus,
  type StartP2PTunnelInput,
  type StartedP2PTunnel,
};

export const NativeBbHolepunchP2p =
  requireOptionalNativeModule<NativeBbHolepunchP2pModule>("BbHolepunchP2p");

const defaultClient = createBbHolepunchP2pClient(NativeBbHolepunchP2p);

export function isAvailable(): boolean {
  return defaultClient.isAvailable();
}

export function handlesBackgroundSuspendNatively(): boolean {
  return defaultClient.handlesBackgroundSuspendNatively();
}

export function setBackgroundSuspendGraceMs(graceMs: number): void {
  defaultClient.setBackgroundSuspendGraceMs(graceMs);
}

export function warmup(): void {
  defaultClient.warmup();
}

export function onTunnelEvent(listener: (event: P2PTunnelEvent) => void): {
  remove(): void;
} {
  return defaultClient.onTunnelEvent(listener);
}

export function startTunnel(
  input: StartP2PTunnelInput,
): Promise<StartedP2PTunnel> {
  return defaultClient.startTunnel(input);
}

export function stopTunnel(tunnelId: number): void {
  defaultClient.stopTunnel(tunnelId);
}

export function suspend(): void {
  defaultClient.suspend();
}

export function resume(): void {
  defaultClient.resume();
}

export function networkChanged(): void {
  defaultClient.networkChanged();
}

export function setRelayThrough(relayKey: string | null): void {
  defaultClient.setRelayThrough(relayKey);
}

import * as NativeP2p from "../../../modules/bb-holepunch-p2p/index";
import type { BbHolepunchP2pBridge } from "./bridge-types";

export const defaultBbHolepunchP2pBridge: BbHolepunchP2pBridge = {
  isAvailable: () => NativeP2p.isAvailable(),
  get handlesBackgroundSuspendNatively(): boolean {
    return NativeP2p.handlesBackgroundSuspendNatively();
  },
  setBackgroundSuspendGraceMs: (graceMs) =>
    NativeP2p.setBackgroundSuspendGraceMs(graceMs),
  warmup: () => NativeP2p.warmup(),
  startTunnel: (input) => NativeP2p.startTunnel(input),
  stopTunnel: (tunnelId) => NativeP2p.stopTunnel(tunnelId),
  suspend: () => NativeP2p.suspend(),
  resume: () => NativeP2p.resume(),
  networkChanged: () => NativeP2p.networkChanged(),
  onTunnelEvent: (listener) => NativeP2p.onTunnelEvent(listener),
};

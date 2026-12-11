export const P2P_LOOPBACK_TOKEN_HEADER = "X-BB-P2P-Token";
export const P2P_LOOPBACK_TOKEN_COOKIE = "__bb_p2p_token";
export const P2P_LOOPBACK_TOKEN_QUERY = "__bb_p2p_token";

export type P2PTunnelStatus =
  | "connecting"
  | "ready"
  | "active"
  | "reconnecting"
  | "suspended"
  | "closed"
  | "error";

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
  workletGeneration?: number;
}

export interface BbHolepunchP2pBridge {
  isAvailable(): boolean;
  readonly handlesBackgroundSuspendNatively?: boolean;
  setBackgroundSuspendGraceMs?(graceMs: number): void;
  warmup(): void;
  startTunnel(input: StartP2PTunnelInput): Promise<StartedP2PTunnel>;
  stopTunnel(tunnelId: number): void;
  suspend(): void;
  resume(): void;
  networkChanged(): void;
  onTunnelEvent(listener: (event: P2PTunnelEvent) => void): {
    remove(): void;
  };
}

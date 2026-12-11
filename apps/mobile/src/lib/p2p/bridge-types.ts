export type P2PTunnelStatus =
  | "connecting"
  | "ready"
  | "reconnecting"
  | "suspended"
  | "closed"
  | "error";

export interface P2PTunnelEvent {
  type: "ready" | "status" | "error" | "worklet-ready" | "network-changed";
  tunnelId: number;
  status: P2PTunnelStatus;
  port?: number;
  clientPublicKey?: string;
  deviceId?: string;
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
}

export interface BbHolepunchP2pBridge {
  isAvailable(): boolean;
  warmup(): void;
  startTunnel(input: StartP2PTunnelInput): Promise<StartedP2PTunnel>;
  stopTunnel(tunnelId: number): void;
  suspend(): void;
  resume(): void;
  networkChanged(): void;
  onTunnelEvent(listener: (event: P2PTunnelEvent) => void): { remove(): void };
}

import type { DeviceAccessRecord, DeviceCryptoDeps } from "../device-auth";
import {
  checkDirectServer,
  pairDirectServer,
  probeDirectServerWithDevice,
  type DirectServerCheck,
} from "../profiles/direct-pairing";
import type { DirectServerP2P } from "../profiles/profile";
import { deterministicP2PLocalPort } from "./deterministic-port";
import type { P2PPairingUriPayload } from "./pairing-uri";
import {
  withP2PLoopbackFetchHeader,
  type ActiveP2PTunnel,
  type EnsureP2PTunnelOptions,
} from "./tunnel-controller";

export interface RetainedP2PPeerOnboarding {
  serverPublicKey: string;
  localPort: number;
  localBaseUrl: string;
  loopbackToken: string;
  redeemedDevice: DeviceAccessRecord | null;
}

export interface P2POnboardingTunnelClient {
  isAvailable(): boolean;
  ensureTunnel(options: EnsureP2PTunnelOptions): Promise<ActiveP2PTunnel>;
}

export interface P2POnboardingDeps {
  controller: P2POnboardingTunnelClient;
  crypto: DeviceCryptoDeps;
  baseFetch: typeof fetch;
  wrapMobileFetch: (fetchImpl: typeof fetch) => typeof fetch;
  deviceName: string;
  deviceLabel: string;
  now?: () => number;
}

export interface P2POnboardingStepResult {
  p2p: DirectServerP2P;
  tunnel: ActiveP2PTunnel;
  check: DirectServerCheck;
}

function tokenResolverForTunnel(
  localBaseUrl: string,
  loopbackToken: string,
): (url: string) => string | null {
  const expectedOrigin = new URL(localBaseUrl).origin;
  return (rawUrl: string) => {
    try {
      return new URL(rawUrl).origin === expectedOrigin ? loopbackToken : null;
    } catch {
      return null;
    }
  };
}

export interface P2POnboardingSession {
  connectUri(
    payload: P2PPairingUriPayload,
    onStageChange?: (stage: "probing" | "pairing", serverUrl?: string) => void,
  ): Promise<P2POnboardingStepResult>;
  redeemCode(
    p2p: DirectServerP2P,
    code: string,
  ): Promise<P2POnboardingStepResult>;
  getRetained(serverPublicKey: string): RetainedP2PPeerOnboarding | null;
  clearPeer(serverPublicKey: string): void;
  clearAll(): void;
}

export function createP2POnboardingSession(
  deps: P2POnboardingDeps,
): P2POnboardingSession {
  const retainedByPeer = new Map<string, RetainedP2PPeerOnboarding>();

  async function ensurePeerTunnel(
    serverPublicKey: string,
    pairingSecret: string | undefined,
    preferredPort?: number,
  ): Promise<{
    retained: RetainedP2PPeerOnboarding;
    tunnel: ActiveP2PTunnel;
    p2p: DirectServerP2P;
    tunnelFetch: typeof fetch;
  }> {
    const previous = retainedByPeer.get(serverPublicKey) ?? null;
    const tunnel = await deps.controller.ensureTunnel({
      serverPublicKey,
      ...(previous === null && pairingSecret !== undefined
        ? { pairingSecret }
        : {}),
      localPort:
        previous?.localPort ??
        preferredPort ??
        deterministicP2PLocalPort(serverPublicKey),
      deviceName: deps.deviceName,
    });
    const nextRetained: RetainedP2PPeerOnboarding = {
      serverPublicKey,
      localPort: tunnel.localPort,
      localBaseUrl: tunnel.localBaseUrl,
      loopbackToken: tunnel.loopbackToken,
      redeemedDevice: previous?.redeemedDevice ?? null,
    };
    retainedByPeer.set(serverPublicKey, nextRetained);
    const tunnelFetch = withP2PLoopbackFetchHeader(
      deps.baseFetch,
      tokenResolverForTunnel(tunnel.localBaseUrl, tunnel.loopbackToken),
    );
    return {
      retained: nextRetained,
      tunnel,
      p2p: {
        serverPublicKey,
        localPort: tunnel.localPort,
      },
      tunnelFetch,
    };
  }

  function persistRetainedDevice(
    serverPublicKey: string,
    check: DirectServerCheck,
  ): void {
    const entry = retainedByPeer.get(serverPublicKey);
    if (!entry) return;
    if (check.kind === "ready" && check.device !== null) {
      entry.redeemedDevice = check.device;
    } else if (check.kind === "failed" && check.device !== undefined) {
      entry.redeemedDevice = check.device;
    }
  }

  return {
    async connectUri(payload, onStageChange) {
      onStageChange?.("probing");
      const { retained, tunnel, p2p, tunnelFetch } = await ensurePeerTunnel(
        payload.serverPublicKeyB64Url,
        payload.pairingSecret,
      );
      if (retained.redeemedDevice !== null) {
        onStageChange?.("pairing", tunnel.localBaseUrl);
        const check = await probeDirectServerWithDevice({
          serverUrl: tunnel.localBaseUrl,
          record: retained.redeemedDevice,
          crypto: deps.crypto,
          fetchImpl: deps.wrapMobileFetch(tunnelFetch),
          ...(deps.now === undefined ? {} : { now: deps.now }),
        });
        persistRetainedDevice(payload.serverPublicKeyB64Url, check);
        return { p2p, tunnel, check };
      }
      if (payload.accessCode !== undefined) {
        onStageChange?.("pairing", tunnel.localBaseUrl);
        const check = await pairDirectServer({
          serverUrl: tunnel.localBaseUrl,
          code: payload.accessCode,
          label: deps.deviceLabel,
          crypto: deps.crypto,
          fetchImpl: deps.wrapMobileFetch(tunnelFetch),
          ...(deps.now === undefined ? {} : { now: deps.now }),
        });
        persistRetainedDevice(payload.serverPublicKeyB64Url, check);
        return { p2p, tunnel, check };
      }
      const check = await checkDirectServer(tunnel.localBaseUrl, tunnelFetch);
      return { p2p, tunnel, check };
    },

    async redeemCode(p2pInput, code) {
      const { retained, tunnel, p2p, tunnelFetch } = await ensurePeerTunnel(
        p2pInput.serverPublicKey,
        undefined,
        p2pInput.localPort,
      );
      const mobileFetch = deps.wrapMobileFetch(tunnelFetch);
      const check =
        retained.redeemedDevice !== null
          ? await probeDirectServerWithDevice({
              serverUrl: tunnel.localBaseUrl,
              record: retained.redeemedDevice,
              crypto: deps.crypto,
              fetchImpl: mobileFetch,
              ...(deps.now === undefined ? {} : { now: deps.now }),
            })
          : await pairDirectServer({
              serverUrl: tunnel.localBaseUrl,
              code,
              label: deps.deviceLabel,
              crypto: deps.crypto,
              fetchImpl: mobileFetch,
              ...(deps.now === undefined ? {} : { now: deps.now }),
            });
      persistRetainedDevice(p2pInput.serverPublicKey, check);
      return { p2p, tunnel, check };
    },

    getRetained(serverPublicKey) {
      return retainedByPeer.get(serverPublicKey) ?? null;
    },

    clearPeer(serverPublicKey) {
      retainedByPeer.delete(serverPublicKey);
    },

    clearAll() {
      retainedByPeer.clear();
    },
  };
}

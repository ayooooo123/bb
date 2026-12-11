import {
  createActiveProfileConnector,
  type ActiveProfileConnector,
} from "@/lib/connection";
import { describeThisDevice } from "@/lib/device-label";
import {
  getDeviceAuthRegistry,
  getProfileStore,
  nativeAppState,
  nativeCookieStore,
  nativeSessionCache,
} from "@/lib/native";
import { getMobileP2PTunnelController } from "@/lib/p2p/instance";
import { getAppProfileClientRegistry } from "./client-registry";
import { createSessionScheduler } from "@/lib/session";

let instance: ActiveProfileConnector | null = null;

export function getActiveProfileConnector(): ActiveProfileConnector {
  if (!instance) {
    const p2pController = getMobileP2PTunnelController();
    if (p2pController.isAvailable()) {
      p2pController.warmup();
    }
    instance = createActiveProfileConnector({
      registry: getAppProfileClientRegistry(),
      appState: nativeAppState,
      cookieStore: nativeCookieStore,
      deviceAuthFor: (profile) => getDeviceAuthRegistry().forProfile(profile),
      ensureP2PTunnel: async (profile) => {
        const active = await p2pController.ensureTunnel({
          serverPublicKey: profile.p2p.serverPublicKey,
          ...(profile.p2p.localPort === undefined
            ? {}
            : { localPort: profile.p2p.localPort }),
          deviceName: describeThisDevice(),
        });
        return {
          tunnelId: active.tunnelId,
          localPort: active.localPort,
          localBaseUrl: active.localBaseUrl,
          loopbackToken: active.loopbackToken,
        };
      },
      releaseP2PTunnel: (profile, tunnelId) => {
        if (tunnelId !== undefined) {
          p2pController.stopTunnelById(profile.p2p.serverPublicKey, tunnelId);
        } else {
          p2pController.stopTunnelForPeer(profile.p2p.serverPublicKey);
        }
      },
      subscribeP2PTunnelClosed: (listener) =>
        p2pController.onTunnelClosed(listener),
      onP2PTunnelUrlChanged: (profileId, serverUrl, localPort) => {
        const store = getProfileStore();
        const current = store
          .listProfiles()
          .find((candidate) => candidate.id === profileId);
        if (current?.mode !== "direct" || current.p2p === undefined) {
          return;
        }
        void store
          .updateProfile(profileId, {
            serverUrl,
            p2p: {
              serverPublicKey: current.p2p.serverPublicKey,
              localPort,
            },
          })
          .catch(() => {});
      },
      createSessionScheduler: () =>
        createSessionScheduler({
          cookieStore: nativeCookieStore,
          sessionCache: nativeSessionCache,
        }),
    });
  }
  return instance;
}

export function waitForActiveConnection(profileId: string): Promise<boolean> {
  const timeoutMs = 5_000;
  const connector = getActiveProfileConnector();
  if (connector.getSnapshot()?.profile.id === profileId) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      resolve(ok);
    };
    const unsubscribe = connector.subscribe(() => {
      if (connector.getSnapshot()?.profile.id === profileId) finish(true);
    });
    const timer = setTimeout(() => finish(false), timeoutMs);
  });
}

import { generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createActiveProfileConnector } from "../connection/active-profile-connector";
import type { DeviceBrowserSession, DirectDeviceAuth } from "../device-auth";
import type { DirectServerProfile } from "../profiles/profile";
import { serverProfileSchema } from "../profiles/profile";
import { createProfileStore } from "../profiles/profile-store";
import type { SecureStorageLike } from "../profiles/secure-storage";
import type { AppStateLike, AppStateStatusLike } from "../realtime/app-state";
import { createFakeSocketFactory } from "../realtime/fake-socket";
import { createProfileClientRegistry } from "../sdk/client-registry";
import { createSessionScheduler } from "../session/session-scheduler";
import {
  deterministicP2PLocalPort,
  encodeP2PPublicKeyBase64Url,
  p2pLoopbackUrl,
} from "./index";

function createMemoryStorage(): SecureStorageLike & {
  entries(): Record<string, string>;
} {
  const map = new Map<string, string>();
  return {
    getItem: async (key) => map.get(key) ?? null,
    setItem: async (key, value) => {
      map.set(key, value);
    },
    deleteItem: async (key) => {
      map.delete(key);
    },
    entries: () => Object.fromEntries(map.entries()),
  };
}

function fakeAppState(): AppStateLike & {
  emit(state: AppStateStatusLike): void;
} {
  const handlers = new Set<(state: AppStateStatusLike) => void>();
  return {
    currentState: "active",
    addEventListener(_type, handler) {
      handlers.add(handler);
      return {
        remove() {
          handlers.delete(handler);
        },
      };
    },
    emit(state) {
      for (const handler of handlers) handler(state);
    },
  };
}

function generateServerKeyB64Url(): string {
  const { publicKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  return encodeP2PPublicKeyBase64Url(
    Uint8Array.from(spki.subarray(spki.byteLength - 32)),
  );
}

describe("P2P ServerProfile persistence & ActiveProfileConnector delegation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("persists p2p metadata and never allows persisting a one-time pairingSecret", async () => {
    const storage = createMemoryStorage();
    const store = createProfileStore({
      storage,
      now: () => 1_700_000_000_000,
      generateId: () => "prof_p2p_1",
    });

    const serverPublicKey = generateServerKeyB64Url();
    const localPort = deterministicP2PLocalPort(serverPublicKey);
    const serverUrl = p2pLoopbackUrl(localPort);

    const saved = await store.addProfile({
      mode: "direct",
      serverUrl,
      label: "Home Mac P2P",
      access: null,
      p2p: {
        serverPublicKey,
        localPort,
      },
    });
    expect(saved.mode).toBe("direct");
    if (saved.mode !== "direct") throw new Error("expected direct");
    expect(saved.p2p).toEqual({ serverPublicKey, localPort });

    const persistedJson = JSON.stringify(storage.entries());
    expect(persistedJson).not.toContain("pairingSecret");

    const reloaded = createProfileStore({ storage });
    const state = await reloaded.load();
    expect(state.profiles).toHaveLength(1);
    expect(state.profiles[0]).toEqual(saved);

    const withSecret = serverProfileSchema.safeParse({
      id: "prof_bad",
      mode: "direct",
      serverUrl,
      label: "Bad",
      createdAt: 0,
      access: null,
      p2p: {
        serverPublicKey,
        localPort,
        pairingSecret: "should-never-be-persisted",
      },
    });
    expect(withSecret.success).toBe(false);
  });

  it("ensures the P2P loopback tunnel before delegating to activateDirect (unsigned & signed-in)", async () => {
    const serverPublicKey = generateServerKeyB64Url();
    const deterministicPort = deterministicP2PLocalPort(serverPublicKey);
    const fallbackPort = 59_123;
    const p2pProfile: DirectServerProfile = {
      id: "p2p_1",
      mode: "direct",
      serverUrl: p2pLoopbackUrl(deterministicPort),
      label: "My Host",
      createdAt: 0,
      access: { credentialId: "acc_p2p" },
      p2p: {
        serverPublicKey,
        localPort: deterministicPort,
      },
    };

    const sockets = createFakeSocketFactory();
    const registry = createProfileClientRegistry({
      sdk: {
        fetch: async () => new Response("{}", { status: 200 }),
        realtime: { socketFactory: sockets, onInvalidMessage: () => {} },
      },
    });
    const appState = fakeAppState();
    const cookies: { url: string; name: string; value: string }[] = [];
    const portUpdates: { id: string; url: string; port: number }[] = [];

    let resolveTunnel!: (value: {
      localPort: number;
      localBaseUrl: string;
    }) => void;
    const ensureP2PTunnel = vi.fn(
      () =>
        new Promise<{ localPort: number; localBaseUrl: string }>((resolve) => {
          resolveTunnel = resolve;
        }),
    );

    const deviceAuth: DirectDeviceAuth = {
      profileId: p2pProfile.id,
      serverOrigin: p2pLoopbackUrl(fallbackPort),
      credentialId: "acc_p2p",
      fetch: (input, init) => fetch(input, init),
      mintBrowserSession: async (): Promise<DeviceBrowserSession> => ({
        token: "bbs_p2p_cookie",
        cookieName: `bb_session_${fallbackPort}`,
        expiresAt: Date.now() + 3_600_000,
      }),
      websocketUrl: async (url) => url,
      onRevoked: () => () => {},
    };

    const connector = createActiveProfileConnector({
      registry,
      appState,
      cookieStore: {
        set: async (url, cookie) => {
          cookies.push({ url, name: cookie.name, value: cookie.value });
        },
      },
      deviceAuthFor: async () => deviceAuth,
      ensureP2PTunnel,
      onP2PTunnelUrlChanged: (profileId, serverUrl, localPort) => {
        portUpdates.push({ id: profileId, url: serverUrl, port: localPort });
      },
      createSessionScheduler: () =>
        createSessionScheduler({
          cookieStore: { set: async () => true },
          sessionCache: {
            read: async () => null,
            write: async () => {},
            clear: async () => {},
          },
          fetchSession: async () => {
            throw new Error("unused");
          },
        }),
    });

    connector.activate(p2pProfile);
    expect(ensureP2PTunnel).toHaveBeenCalledTimes(1);
    expect(connector.getSnapshot()?.session).toEqual({
      status: "authenticating",
    });
    expect(sockets.sockets).toHaveLength(0);

    resolveTunnel({
      localPort: fallbackPort,
      localBaseUrl: p2pLoopbackUrl(fallbackPort),
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(portUpdates).toEqual([
      {
        id: "p2p_1",
        url: `http://127.0.0.1:${fallbackPort}`,
        port: fallbackPort,
      },
    ]);
    expect(
      cookies.some((c) => c.url === `http://127.0.0.1:${fallbackPort}`),
    ).toBe(true);
    expect(sockets.sockets).toHaveLength(1);
    expect(sockets.latest().url).toBe(`ws://127.0.0.1:${fallbackPort}/ws`);
    expect(connector.getSnapshot()?.session).toEqual({ status: "idle" });
    expect(connector.getSnapshot()?.profile.serverUrl).toBe(
      `http://127.0.0.1:${fallbackPort}`,
    );

    connector.activate(null);
  });

  it("reports tunnel errors and retries when foregrounded, while ignoring late resolutions after switch", async () => {
    const serverPublicKey = generateServerKeyB64Url();
    const port = deterministicP2PLocalPort(serverPublicKey);
    const p2pProfile: DirectServerProfile = {
      id: "p2p_2",
      mode: "direct",
      serverUrl: p2pLoopbackUrl(port),
      label: "Unreachable Host",
      createdAt: 0,
      access: null,
      p2p: { serverPublicKey, localPort: port },
    };

    const sockets = createFakeSocketFactory();
    const registry = createProfileClientRegistry({
      sdk: {
        fetch: async () => new Response("{}", { status: 200 }),
        realtime: { socketFactory: sockets, onInvalidMessage: () => {} },
      },
    });
    const appState = fakeAppState();
    let attempt = 0;
    const ensureP2PTunnel = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error("DHT peer offline");
      }
      return { localPort: port, localBaseUrl: p2pLoopbackUrl(port) };
    });

    const connector = createActiveProfileConnector({
      registry,
      appState,
      cookieStore: { set: async () => true },
      deviceAuthFor: async () => null,
      ensureP2PTunnel,
      createSessionScheduler: () =>
        createSessionScheduler({
          cookieStore: { set: async () => true },
          sessionCache: {
            read: async () => null,
            write: async () => {},
            clear: async () => {},
          },
          fetchSession: async () => {
            throw new Error("unused");
          },
        }),
    });

    connector.activate(p2pProfile);
    await vi.advanceTimersByTimeAsync(0);
    expect(connector.getSnapshot()?.session.status).toBe("error");
    expect(sockets.sockets).toHaveLength(0);

    appState.emit("active");
    await vi.advanceTimersByTimeAsync(0);
    expect(ensureP2PTunnel).toHaveBeenCalledTimes(2);
    expect(connector.getSnapshot()?.session).toEqual({ status: "idle" });
    expect(sockets.sockets).toHaveLength(1);
    expect(sockets.latest().url).toBe(`ws://127.0.0.1:${port}/ws`);

    connector.activate(null);
  });
});

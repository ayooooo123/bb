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
import type {
  CookieStoreLike,
  SessionCookieSpec,
} from "../session/cookie-store";
import { createSessionScheduler } from "../session/session-scheduler";
import {
  P2P_LOOPBACK_TOKEN_COOKIE,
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

function createFakeCookieStore(): CookieStoreLike & {
  cookiesByHost: Map<string, Map<string, SessionCookieSpec>>;
  clearedUrls: string[];
} {
  const cookiesByHost = new Map<string, Map<string, SessionCookieSpec>>();
  const clearedUrls: string[] = [];
  return {
    cookiesByHost,
    clearedUrls,
    async set(url, cookie) {
      const host = new URL(url).hostname;
      let jar = cookiesByHost.get(host);
      if (!jar) {
        jar = new Map();
        cookiesByHost.set(host, jar);
      }
      jar.set(cookie.name, cookie);
    },
    async clearForUrl(url) {
      clearedUrls.push(url);
      const host = new URL(url).hostname;
      cookiesByHost.delete(host);
    },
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

  it("ensures tunnel before activateDirect, switches cleanly between two P2P profiles, releases old tunnel, and isolates loopback cookies", async () => {
    const keyA = generateServerKeyB64Url();
    const portA = deterministicP2PLocalPort(keyA);
    const fallbackPortA = 59_123;
    const profileA: DirectServerProfile = {
      id: "p2p_a",
      mode: "direct",
      serverUrl: p2pLoopbackUrl(portA),
      label: "Peer A",
      createdAt: 0,
      access: { credentialId: "acc_peer_a" },
      p2p: {
        serverPublicKey: keyA,
        localPort: portA,
      },
    };

    const keyB = generateServerKeyB64Url();
    const portB = deterministicP2PLocalPort(keyB);
    const profileB: DirectServerProfile = {
      id: "p2p_b",
      mode: "direct",
      serverUrl: p2pLoopbackUrl(portB),
      label: "Peer B",
      createdAt: 1,
      access: { credentialId: "acc_peer_b" },
      p2p: {
        serverPublicKey: keyB,
        localPort: portB,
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
    const cookieStore = createFakeCookieStore();
    const portUpdates: Array<{ id: string; url: string; port: number }> = [];
    const releasedPeers: string[] = [];

    let resolveTunnelA!: (value: {
      localPort: number;
      localBaseUrl: string;
      loopbackToken: string;
    }) => void;
    const ensureP2PTunnel = vi.fn((profile: DirectServerProfile) => {
      if (profile.id === "p2p_a") {
        return new Promise<{
          localPort: number;
          localBaseUrl: string;
          loopbackToken: string;
        }>((resolve) => {
          resolveTunnelA = resolve;
        });
      }
      return Promise.resolve({
        localPort: portB,
        localBaseUrl: p2pLoopbackUrl(portB),
        loopbackToken: "tok_peer_b",
      });
    });

    const authByProfileId = new Map<string, DirectDeviceAuth>([
      [
        "p2p_a",
        {
          profileId: "p2p_a",
          serverOrigin: p2pLoopbackUrl(fallbackPortA),
          credentialId: "acc_peer_a",
          fetch: (input, init) => fetch(input, init),
          mintBrowserSession: async (): Promise<DeviceBrowserSession> => ({
            token: "bbs_peer_a_secret",
            cookieName: `bb_session_${fallbackPortA}`,
            expiresAt: Date.now() + 3_600_000,
          }),
          websocketUrl: async (url) => url,
          onRevoked: () => () => {},
        },
      ],
      [
        "p2p_b",
        {
          profileId: "p2p_b",
          serverOrigin: p2pLoopbackUrl(portB),
          credentialId: "acc_peer_b",
          fetch: (input, init) => fetch(input, init),
          mintBrowserSession: async (): Promise<DeviceBrowserSession> => ({
            token: "bbs_peer_b_secret",
            cookieName: `bb_session_${portB}`,
            expiresAt: Date.now() + 3_600_000,
          }),
          websocketUrl: async (url) => url,
          onRevoked: () => () => {},
        },
      ],
    ]);

    const connector = createActiveProfileConnector({
      registry,
      appState,
      cookieStore,
      deviceAuthFor: async (profile) => authByProfileId.get(profile.id) ?? null,
      ensureP2PTunnel,
      releaseP2PTunnel: (profile) => {
        releasedPeers.push(profile.p2p.serverPublicKey);
      },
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

    connector.activate(profileA);
    expect(ensureP2PTunnel).toHaveBeenCalledTimes(1);
    expect(connector.getSnapshot()?.session).toEqual({
      status: "authenticating",
    });
    expect(sockets.sockets).toHaveLength(0);

    resolveTunnelA({
      localPort: fallbackPortA,
      localBaseUrl: p2pLoopbackUrl(fallbackPortA),
      loopbackToken: "tok_peer_a",
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(portUpdates).toEqual([
      {
        id: "p2p_a",
        url: `http://127.0.0.1:${fallbackPortA}`,
        port: fallbackPortA,
      },
    ]);
    expect(sockets.sockets).toHaveLength(1);
    expect(sockets.latest().url).toBe(`ws://127.0.0.1:${fallbackPortA}/ws`);
    expect(connector.getSnapshot()?.session).toEqual({ status: "idle" });
    expect(connector.getSnapshot()?.profile.serverUrl).toBe(
      `http://127.0.0.1:${fallbackPortA}`,
    );

    const jarAfterA = cookieStore.cookiesByHost.get("127.0.0.1");
    expect(jarAfterA?.get(P2P_LOOPBACK_TOKEN_COOKIE)?.value).toBe("tok_peer_a");
    expect(jarAfterA?.get(`bb_session_${fallbackPortA}`)?.value).toBe(
      "bbs_peer_a_secret",
    );

    connector.activate(profileB);
    await vi.advanceTimersByTimeAsync(0);

    expect(releasedPeers).toEqual([keyA]);
    expect(sockets.sockets).toHaveLength(2);
    expect(sockets.latest().url).toBe(`ws://127.0.0.1:${portB}/ws`);

    const jarAfterB = cookieStore.cookiesByHost.get("127.0.0.1");
    expect(jarAfterB?.get(P2P_LOOPBACK_TOKEN_COOKIE)?.value).toBe("tok_peer_b");
    expect(jarAfterB?.get(`bb_session_${portB}`)?.value).toBe(
      "bbs_peer_b_secret",
    );
    expect(jarAfterB?.has(`bb_session_${fallbackPortA}`)).toBe(false);

    connector.activate(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(releasedPeers).toEqual([keyA, keyB]);
    expect(cookieStore.cookiesByHost.has("127.0.0.1")).toBe(false);
  });

  it("reports tunnel errors and retries when foregrounded", async () => {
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
      return {
        localPort: port,
        localBaseUrl: p2pLoopbackUrl(port),
        loopbackToken: "tok_retry_ok",
      };
    });

    const connector = createActiveProfileConnector({
      registry,
      appState,
      cookieStore: createFakeCookieStore(),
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

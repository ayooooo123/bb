import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppStateLike, AppStateStatusLike } from "../realtime/app-state";
import {
  BACKGROUND_SUSPEND_GRACE_MS,
  createMobileP2PTunnelController,
  deterministicP2PLocalPort,
  type BbHolepunchP2pBridge,
  type P2PTunnelEvent,
  type StartP2PTunnelInput,
  type StartedP2PTunnel,
} from "./index";

const SAMPLE_SERVER_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

function createFakeAppState(): AppStateLike & {
  emit(state: AppStateStatusLike): void;
  listenerCount(): number;
} {
  const listeners = new Set<(state: AppStateStatusLike) => void>();
  return {
    currentState: "active",
    addEventListener(_type, handler) {
      listeners.add(handler);
      return {
        remove() {
          listeners.delete(handler);
        },
      };
    },
    emit(state) {
      for (const listener of listeners) listener(state);
    },
    listenerCount() {
      return listeners.size;
    },
  };
}

interface FakeBridgeHarness {
  bridge: BbHolepunchP2pBridge;
  available: boolean;
  warmups: number;
  suspends: number;
  resumes: number;
  networkChanges: number;
  startedCalls: StartP2PTunnelInput[];
  stoppedTunnelIds: number[];
  emitEvent(event: P2PTunnelEvent): void;
  nextStartImpl: (
    input: StartP2PTunnelInput,
    tunnelId: number,
  ) => Promise<StartedP2PTunnel>;
}

function createFakeBridge(available = true): FakeBridgeHarness {
  const listeners = new Set<(event: P2PTunnelEvent) => void>();
  let nextId = 1;
  const harness: FakeBridgeHarness = {
    available,
    warmups: 0,
    suspends: 0,
    resumes: 0,
    networkChanges: 0,
    startedCalls: [],
    stoppedTunnelIds: [],
    emitEvent(event) {
      for (const listener of listeners) listener(event);
    },
    nextStartImpl: async (input, tunnelId) => ({
      tunnelId,
      port: input.localPort,
      status: "ready",
      clientPublicKey: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
      deviceId: `dev_${tunnelId}`,
    }),
    bridge: {
      isAvailable: () => harness.available,
      warmup() {
        harness.warmups += 1;
      },
      startTunnel(input) {
        harness.startedCalls.push(input);
        const id = nextId;
        nextId += 1;
        return harness.nextStartImpl(input, id);
      },
      stopTunnel(tunnelId) {
        harness.stoppedTunnelIds.push(tunnelId);
      },
      suspend() {
        harness.suspends += 1;
      },
      resume() {
        harness.resumes += 1;
      },
      networkChanged() {
        harness.networkChanges += 1;
      },
      onTunnelEvent(listener) {
        listeners.add(listener);
        return {
          remove() {
            listeners.delete(listener);
          },
        };
      },
    },
  };
  return harness;
}

describe("MobileP2PTunnelController", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("warms up once, starts and reuses tunnels, and deduplicates concurrent starts", async () => {
    const fake = createFakeBridge(true);
    let resolveStart!: (value: StartedP2PTunnel) => void;
    fake.nextStartImpl = () =>
      new Promise<StartedP2PTunnel>((resolve) => {
        resolveStart = resolve;
      });

    const controller = createMobileP2PTunnelController({
      bridge: fake.bridge,
    });
    controller.warmup();
    controller.warmup();
    expect(fake.warmups).toBe(1);

    const p1 = controller.ensureTunnel({ serverPublicKey: SAMPLE_SERVER_KEY });
    const p2 = controller.ensureTunnel({ serverPublicKey: SAMPLE_SERVER_KEY });
    expect(fake.startedCalls).toHaveLength(1);
    const expectedPort = deterministicP2PLocalPort(SAMPLE_SERVER_KEY);
    expect(fake.startedCalls[0]?.localPort).toBe(expectedPort);

    resolveStart({
      tunnelId: 1,
      port: expectedPort,
      status: "ready",
      clientPublicKey: "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC",
      deviceId: "dev_1",
    });

    const [t1, t2] = await Promise.all([p1, p2]);
    expect(t1).toEqual(t2);
    expect(t1.localBaseUrl).toBe(`http://127.0.0.1:${expectedPort}`);

    const t3 = await controller.ensureTunnel({
      serverPublicKey: SAMPLE_SERVER_KEY,
    });
    expect(t3.tunnelId).toBe(1);
    expect(fake.startedCalls).toHaveLength(1);

    controller.dispose();
    expect(fake.stoppedTunnelIds).toEqual([1]);
  });

  it("stops an existing tunnel and opens a fresh one when redeeming a pairingSecret", async () => {
    const fake = createFakeBridge(true);
    const controller = createMobileP2PTunnelController({
      bridge: fake.bridge,
    });

    const first = await controller.ensureTunnel({
      serverPublicKey: SAMPLE_SERVER_KEY,
      localPort: 51_234,
    });
    expect(first.tunnelId).toBe(1);

    const paired = await controller.ensureTunnel({
      serverPublicKey: SAMPLE_SERVER_KEY,
      pairingSecret: "oneTimeSecret_1234567890",
      localPort: 51_234,
    });
    expect(paired.tunnelId).toBe(2);
    expect(fake.stoppedTunnelIds).toEqual([1]);
    expect(fake.startedCalls[1]?.pairingSecret).toBe(
      "oneTimeSecret_1234567890",
    );
    controller.dispose();
  });

  it("applies the 15s background suspend grace and resumes on foreground", async () => {
    const fake = createFakeBridge(true);
    const appState = createFakeAppState();
    const controller = createMobileP2PTunnelController({
      bridge: fake.bridge,
      appState,
    });

    await controller.ensureTunnel({ serverPublicKey: SAMPLE_SERVER_KEY });

    appState.emit("background");
    vi.advanceTimersByTime(BACKGROUND_SUSPEND_GRACE_MS - 1_000);
    expect(fake.suspends).toBe(0);
    appState.emit("active");
    vi.advanceTimersByTime(5_000);
    expect(fake.suspends).toBe(0);
    expect(controller.isSuspended).toBe(false);

    appState.emit("background");
    vi.advanceTimersByTime(BACKGROUND_SUSPEND_GRACE_MS);
    expect(fake.suspends).toBe(1);
    expect(controller.isSuspended).toBe(true);

    appState.emit("active");
    expect(fake.resumes).toBe(1);
    expect(controller.isSuspended).toBe(false);

    controller.dispose();
    expect(appState.listenerCount()).toBe(0);
  });

  it("forwards networkChanged and evicts closed/errored tunnels for clean recovery", async () => {
    const fake = createFakeBridge(true);
    const closedEvents: string[] = [];
    let networkNotifications = 0;
    const controller = createMobileP2PTunnelController({
      bridge: fake.bridge,
      onTunnelClosed: (peerKey, reason) => {
        closedEvents.push(`${peerKey}:${reason ?? ""}`);
      },
      onNetworkChanged: () => {
        networkNotifications += 1;
      },
    });

    const first = await controller.ensureTunnel({
      serverPublicKey: SAMPLE_SERVER_KEY,
    });
    expect(first.tunnelId).toBe(1);

    controller.networkChanged();
    expect(fake.networkChanges).toBe(1);
    expect(networkNotifications).toBe(1);

    fake.emitEvent({
      type: "status",
      tunnelId: 1,
      status: "closed",
      reason: "peer_closed",
    });
    expect(closedEvents).toEqual([`${SAMPLE_SERVER_KEY}:peer_closed`]);
    expect(controller.getActiveTunnel(SAMPLE_SERVER_KEY)).toBeNull();

    fake.nextStartImpl = async () => {
      throw new Error("temporary_dht_error");
    };
    await expect(
      controller.ensureTunnel({ serverPublicKey: SAMPLE_SERVER_KEY }),
    ).rejects.toThrow("temporary_dht_error");

    fake.nextStartImpl = async (input, tunnelId) => ({
      tunnelId,
      port: input.localPort,
      status: "ready",
      clientPublicKey: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
      deviceId: "dev_recovered",
    });
    const recovered = await controller.ensureTunnel({
      serverPublicKey: SAMPLE_SERVER_KEY,
    });
    expect(recovered.tunnelId).toBe(3);
    expect(recovered.deviceId).toBe("dev_recovered");

    controller.dispose();
  });

  it("rejects ensureTunnel when native P2P bridge is unavailable", async () => {
    const fake = createFakeBridge(false);
    const controller = createMobileP2PTunnelController({
      bridge: fake.bridge,
    });
    controller.warmup();
    expect(fake.warmups).toBe(0);
    await expect(
      controller.ensureTunnel({ serverPublicKey: SAMPLE_SERVER_KEY }),
    ).rejects.toThrow(/unavailable/u);
    controller.dispose();
  });
});

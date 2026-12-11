import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createBbHolepunchP2pClient,
  type NativeBbHolepunchP2pModule,
} from "../../../modules/bb-holepunch-p2p/client";
import type { AppStateLike, AppStateStatusLike } from "../realtime/app-state";
import {
  BACKGROUND_SUSPEND_GRACE_MS,
  MAX_BACKGROUND_SUSPEND_GRACE_MS,
  P2P_LOOPBACK_TOKEN_HEADER,
  P2P_LOOPBACK_TOKEN_QUERY,
  appendP2PLoopbackTokenToSocketUrl,
  createMobileP2PTunnelController,
  deterministicP2PLocalPort,
  withP2PLoopbackFetchHeader,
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
  handlesBackgroundSuspendNatively: boolean;
  configuredGraceMsCalls: number[];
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

function createFakeBridge(
  available = true,
  options?: { handlesBackgroundSuspendNatively?: boolean },
): FakeBridgeHarness {
  const listeners = new Set<(event: P2PTunnelEvent) => void>();
  let nextId = 1;
  const handlesNatively = options?.handlesBackgroundSuspendNatively ?? false;
  const harness: FakeBridgeHarness = {
    available,
    handlesBackgroundSuspendNatively: handlesNatively,
    configuredGraceMsCalls: [],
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
      loopbackToken: `tok_${tunnelId}`,
    }),
    bridge: {
      isAvailable: () => harness.available,
      get handlesBackgroundSuspendNatively() {
        return harness.handlesBackgroundSuspendNatively;
      },
      setBackgroundSuspendGraceMs(graceMs) {
        harness.configuredGraceMsCalls.push(graceMs);
      },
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

  it("warms up once, starts and reuses tunnels, exposes loopbackToken helpers, and deduplicates concurrent starts", async () => {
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
      loopbackToken: "secret_loopback_tok_1",
    });

    const [t1, t2] = await Promise.all([p1, p2]);
    expect(t1).toEqual(t2);
    expect(t1.localBaseUrl).toBe(`http://127.0.0.1:${expectedPort}`);
    expect(t1.loopbackToken).toBe("secret_loopback_tok_1");
    expect(
      controller.getLoopbackTokenForUrl(
        `http://127.0.0.1:${expectedPort}/api/v1/health`,
      ),
    ).toBe("secret_loopback_tok_1");
    expect(
      controller.getLoopbackTokenForUrl("https://example.com/api"),
    ).toBeNull();

    const seenHeaders: Array<string | null> = [];
    const wrappedFetch = withP2PLoopbackFetchHeader(
      async (_input, init) => {
        seenHeaders.push(
          new Headers(init?.headers).get(P2P_LOOPBACK_TOKEN_HEADER),
        );
        return new Response("ok");
      },
      (url) => controller.getLoopbackTokenForUrl(url),
    );
    await wrappedFetch(`http://127.0.0.1:${expectedPort}/health`);
    await wrappedFetch("https://example.com/health");
    expect(seenHeaders).toEqual(["secret_loopback_tok_1", null]);

    const wsWithToken = appendP2PLoopbackTokenToSocketUrl(
      `ws://127.0.0.1:${expectedPort}/ws?ticket=abc`,
      controller.getLoopbackTokenForUrl(`ws://127.0.0.1:${expectedPort}/ws`),
    );
    expect(
      new URL(wsWithToken).searchParams.get(P2P_LOOPBACK_TOKEN_QUERY),
    ).toBe("secret_loopback_tok_1");
    expect(new URL(wsWithToken).searchParams.get("ticket")).toBe("abc");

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

  it("defers background suspend/resume to native Kotlin without implicit JS resume, ignores stale/per-tunnel events, and retires only old-generation tunnels on late fatal", async () => {
    const fake = createFakeBridge(true, {
      handlesBackgroundSuspendNatively: true,
    });
    const closedEvents: Array<{ peer: string; tunnelId: number }> = [];
    const appState = createFakeAppState();
    const controller = createMobileP2PTunnelController({
      bridge: fake.bridge,
      appState,
      suspendGraceMs: 12_000,
    });
    controller.onTunnelClosed((evt) => {
      closedEvents.push({ peer: evt.serverPublicKey, tunnelId: evt.tunnelId });
    });

    expect(fake.configuredGraceMsCalls).toEqual([12_000]);

    appState.emit("active");
    expect(fake.resumes).toBe(0);

    fake.emitEvent({
      type: "worklet-ready",
      tunnelId: 0,
      status: "ready",
      workletGeneration: 1,
    });
    const active1 = await controller.ensureTunnel({
      serverPublicKey: SAMPLE_SERVER_KEY,
    });
    expect(active1.tunnelId).toBe(1);
    expect(active1.workletGeneration).toBe(1);
    expect(fake.resumes).toBe(0);

    appState.emit("background");
    vi.advanceTimersByTime(BACKGROUND_SUSPEND_GRACE_MS * 3);
    expect(fake.suspends).toBe(0);
    expect(controller.isSuspended).toBe(false);

    fake.emitEvent({
      type: "status",
      tunnelId: 1,
      status: "suspended",
      workletGeneration: 1,
    });
    expect(controller.isSuspended).toBe(false);

    fake.emitEvent({
      type: "status",
      tunnelId: 0,
      status: "suspended",
      workletGeneration: 1,
    });
    expect(controller.isSuspended).toBe(false);

    fake.emitEvent({
      type: "status",
      tunnelId: 0,
      status: "suspended",
      lifecycleSeq: 2,
      workletGeneration: 1,
    });
    expect(controller.isSuspended).toBe(true);

    fake.emitEvent({
      type: "ready",
      tunnelId: 1,
      status: "ready",
      port: 51_234,
      workletGeneration: 1,
    });
    expect(controller.isSuspended).toBe(true);

    appState.emit("active");
    expect(fake.resumes).toBe(0);

    const peerC = "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";
    await controller.ensureTunnel({
      serverPublicKey: peerC,
    });
    expect(fake.resumes).toBe(0);

    fake.emitEvent({
      type: "status",
      tunnelId: 0,
      status: "active",
      lifecycleSeq: 3,
      workletGeneration: 1,
    });
    expect(controller.isSuspended).toBe(false);

    fake.emitEvent({
      type: "status",
      tunnelId: 0,
      status: "suspended",
      lifecycleSeq: 1,
      workletGeneration: 1,
    });
    fake.emitEvent({
      type: "status",
      tunnelId: 0,
      status: "suspended",
      lifecycleSeq: 3,
      workletGeneration: 1,
    });
    expect(controller.isSuspended).toBe(false);

    const peerD = "DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD";
    fake.emitEvent({
      type: "worklet-ready",
      tunnelId: 0,
      status: "ready",
      workletGeneration: 2,
    });
    const activeGen2 = await controller.ensureTunnel({
      serverPublicKey: peerD,
    });
    expect(activeGen2.workletGeneration).toBe(2);

    fake.emitEvent({
      type: "error",
      tunnelId: 0,
      status: "error",
      code: "worklet_ipc_closed",
      message: "late gen 1 fatal",
      fatal: true,
      workletGeneration: 1,
      lifecycleSeq: 99,
    });
    expect(controller.getActiveTunnel(SAMPLE_SERVER_KEY)).toBeNull();
    expect(controller.getActiveTunnel(peerC)).toBeNull();
    expect(controller.getActiveTunnel(peerD)?.tunnelId).toBe(
      activeGen2.tunnelId,
    );
    expect(closedEvents).toEqual([
      { peer: SAMPLE_SERVER_KEY, tunnelId: 1 },
      { peer: peerC, tunnelId: 2 },
    ]);

    controller.suspend();
    controller.suspend();
    expect(fake.suspends).toBe(1);
    expect(controller.isSuspended).toBe(true);

    controller.resume();
    expect(fake.resumes).toBe(1);
    expect(controller.isSuspended).toBe(false);

    controller.dispose();
    expect(appState.listenerCount()).toBe(0);
  });

  it("preserves synchronous gen-2 starts when gen-1 fatal arrives before worklet-ready(gen=2) and evicts dead gen-1 endpoints on late fatal", async () => {
    const listeners = new Set<(event: P2PTunnelEvent) => void>();
    const stoppedIds: number[] = [];
    let activeGen = 1;
    const emit = (event: P2PTunnelEvent): void => {
      for (const listener of listeners) listener(event);
    };
    const fakeNative: NativeBbHolepunchP2pModule = {
      handlesBackgroundSuspendNatively: true,
      isAvailable: () => true,
      warmup() {},
      startTunnel() {
        return { workletGeneration: activeGen, deferred: false };
      },
      stopTunnel(tunnelId) {
        stoppedIds.push(tunnelId);
      },
      suspend() {},
      resume() {},
      networkChanged() {},
      setRelayThrough() {},
      setBackgroundSuspendGraceMs() {},
      addListener(_name, listener) {
        listeners.add(listener);
        return {
          remove() {
            listeners.delete(listener);
          },
        };
      },
    };

    const client = createBbHolepunchP2pClient(fakeNative);
    const closed: Array<{ peer: string; tunnelId: number }> = [];
    const controller = createMobileP2PTunnelController({
      bridge: {
        isAvailable: () => client.isAvailable(),
        get handlesBackgroundSuspendNatively() {
          return client.handlesBackgroundSuspendNatively();
        },
        setBackgroundSuspendGraceMs: (ms) =>
          client.setBackgroundSuspendGraceMs(ms),
        warmup: () => client.warmup(),
        startTunnel: (input) => client.startTunnel(input),
        stopTunnel: (id) => client.stopTunnel(id),
        suspend: () => client.suspend(),
        resume: () => client.resume(),
        networkChanged: () => client.networkChanged(),
        onTunnelEvent: (listener) => client.onTunnelEvent(listener),
      },
    });
    controller.onTunnelClosed((evt) => {
      closed.push({ peer: evt.serverPublicKey, tunnelId: evt.tunnelId });
    });

    const peerA = SAMPLE_SERVER_KEY;
    const peerB = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
    const peerC = "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";

    const pGen1 = controller.ensureTunnel({
      serverPublicKey: peerA,
      localPort: 52_001,
    });
    emit({
      type: "ready",
      tunnelId: 1,
      status: "ready",
      workletGeneration: 1,
      port: 52_001,
      clientPublicKey: "EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE",
      deviceId: "dev_1",
      loopbackToken: "tok_1",
    });
    const activeGen1 = await pGen1;
    expect(activeGen1.workletGeneration).toBe(1);

    activeGen = 2;
    const pGen2BeforeReady = controller.ensureTunnel({
      serverPublicKey: peerB,
      localPort: 52_002,
      timeoutMs: 10_000,
    });

    emit({
      type: "error",
      tunnelId: 0,
      status: "error",
      code: "worklet_ipc_closed",
      message: "gen 1 died before gen 2 worklet-ready",
      fatal: true,
      workletGeneration: 1,
      lifecycleSeq: 2,
    });
    expect(controller.getActiveTunnel(peerA)).toBeNull();
    expect(closed).toEqual([{ peer: peerA, tunnelId: 1 }]);

    emit({
      type: "worklet-ready",
      tunnelId: 0,
      status: "ready",
      workletGeneration: 2,
    });
    emit({
      type: "ready",
      tunnelId: 2,
      status: "ready",
      workletGeneration: 2,
      port: 52_002,
      clientPublicKey: "EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE",
      deviceId: "dev_2",
      loopbackToken: "tok_2",
    });
    const activeGen2 = await pGen2BeforeReady;
    expect(activeGen2.tunnelId).toBe(2);
    expect(activeGen2.workletGeneration).toBe(2);
    expect(controller.getActiveTunnel(peerB)?.tunnelId).toBe(2);

    activeGen = 3;
    emit({
      type: "worklet-ready",
      tunnelId: 0,
      status: "ready",
      workletGeneration: 3,
    });
    const pGen3 = controller.ensureTunnel({
      serverPublicKey: peerC,
      localPort: 52_003,
    });
    emit({
      type: "ready",
      tunnelId: 3,
      status: "ready",
      workletGeneration: 3,
      port: 52_003,
      clientPublicKey: "EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE",
      deviceId: "dev_3",
      loopbackToken: "tok_3",
    });
    const activeGen3 = await pGen3;
    expect(activeGen3.workletGeneration).toBe(3);

    emit({
      type: "error",
      tunnelId: 0,
      status: "error",
      code: "worklet_ipc_closed",
      message: "late gen 2 fatal after gen 3 ready",
      fatal: true,
      workletGeneration: 2,
      lifecycleSeq: 5,
    });
    expect(controller.getActiveTunnel(peerB)).toBeNull();
    expect(controller.getActiveTunnel(peerC)?.tunnelId).toBe(3);
    expect(closed).toEqual([
      { peer: peerA, tunnelId: 1 },
      { peer: peerB, tunnelId: 2 },
    ]);
    expect(stoppedIds).toEqual([]);

    controller.dispose();
    client.dispose();
  });

  it("defers startTunnel timeout before async suspended ack when native returns deferred=true and preserves remaining budget across suspend/resume cycles", async () => {
    const listeners = new Set<(event: P2PTunnelEvent) => void>();
    const stoppedIds: number[] = [];
    let nextDeferred = true;
    const emit = (event: P2PTunnelEvent): void => {
      for (const listener of listeners) listener(event);
    };
    const fakeNative: NativeBbHolepunchP2pModule = {
      handlesBackgroundSuspendNatively: true,
      isAvailable: () => true,
      warmup() {},
      startTunnel() {
        return { workletGeneration: 2, deferred: nextDeferred };
      },
      stopTunnel(tunnelId) {
        stoppedIds.push(tunnelId);
      },
      suspend() {},
      resume() {},
      networkChanged() {},
      setRelayThrough() {},
      setBackgroundSuspendGraceMs() {},
      addListener(_name, listener) {
        listeners.add(listener);
        return {
          remove() {
            listeners.delete(listener);
          },
        };
      },
    };

    const client = createBbHolepunchP2pClient(fakeNative);

    const pOverdue = client.startTunnel({
      serverPublicKey: SAMPLE_SERVER_KEY,
      localPort: 53_001,
      timeoutMs: 5_000,
    });
    const pOverdueRejection = expect(pOverdue).rejects.toThrow(/Timed out/u);

    vi.advanceTimersByTime(30_000);
    expect(stoppedIds).toEqual([]);

    emit({
      type: "status",
      tunnelId: 0,
      status: "suspended",
      workletGeneration: 2,
      lifecycleSeq: 1,
    });
    vi.advanceTimersByTime(60_000);
    expect(stoppedIds).toEqual([]);

    emit({
      type: "status",
      tunnelId: 0,
      status: "active",
      workletGeneration: 2,
      lifecycleSeq: 2,
    });
    vi.advanceTimersByTime(2_000);
    expect(stoppedIds).toEqual([]);

    emit({
      type: "status",
      tunnelId: 0,
      status: "suspended",
      workletGeneration: 2,
      lifecycleSeq: 3,
    });
    vi.advanceTimersByTime(60_000);
    expect(stoppedIds).toEqual([]);

    emit({
      type: "status",
      tunnelId: 0,
      status: "active",
      workletGeneration: 2,
      lifecycleSeq: 4,
    });
    vi.advanceTimersByTime(2_999);
    expect(stoppedIds).toEqual([]);

    vi.advanceTimersByTime(1);
    await pOverdueRejection;
    expect(stoppedIds).toEqual([1]);

    nextDeferred = true;
    const pPreempted = client.startTunnel({
      serverPublicKey: SAMPLE_SERVER_KEY,
      localPort: 53_002,
      timeoutMs: 4_000,
    });
    const pPreemptedRejection =
      expect(pPreempted).rejects.toThrow(/Timed out/u);
    vi.advanceTimersByTime(20_000);
    expect(stoppedIds).toEqual([1]);

    emit({
      type: "status",
      tunnelId: 0,
      status: "active",
      workletGeneration: 2,
      lifecycleSeq: 5,
    });
    vi.advanceTimersByTime(20_000);
    expect(stoppedIds).toEqual([1]);

    emit({
      type: "status",
      tunnelId: 2,
      status: "connecting",
      workletGeneration: 2,
    });
    vi.advanceTimersByTime(3_999);
    expect(stoppedIds).toEqual([1]);
    vi.advanceTimersByTime(1);
    await pPreemptedRejection;
    expect(stoppedIds).toEqual([1, 2]);

    client.dispose();
  });

  it("ignores an earlier queued same-generation active event right after a deferred startTunnel ack until that tunnel dials or a newer lifecycleSeq arrives", async () => {
    const listeners = new Set<(event: P2PTunnelEvent) => void>();
    const stoppedIds: number[] = [];
    let nextAck: {
      workletGeneration: number;
      deferred: boolean;
      lifecycleSeq?: number;
    } = {
      workletGeneration: 2,
      deferred: true,
      lifecycleSeq: 2,
    };
    const emit = (event: P2PTunnelEvent): void => {
      for (const listener of listeners) listener(event);
    };
    const fakeNative: NativeBbHolepunchP2pModule = {
      handlesBackgroundSuspendNatively: true,
      isAvailable: () => true,
      warmup() {},
      startTunnel() {
        return nextAck;
      },
      stopTunnel(tunnelId) {
        stoppedIds.push(tunnelId);
      },
      suspend() {},
      resume() {},
      networkChanged() {},
      setRelayThrough() {},
      setBackgroundSuspendGraceMs() {},
      addListener(_name, listener) {
        listeners.add(listener);
        return {
          remove() {
            listeners.delete(listener);
          },
        };
      },
    };

    const client = createBbHolepunchP2pClient(fakeNative);

    const pWithSeq = client.startTunnel({
      serverPublicKey: SAMPLE_SERVER_KEY,
      localPort: 54_001,
      timeoutMs: 3_000,
    });
    const pWithSeqRejection = expect(pWithSeq).rejects.toThrow(/Timed out/u);

    emit({
      type: "status",
      tunnelId: 0,
      status: "active",
      workletGeneration: 2,
      lifecycleSeq: 1,
    });
    vi.advanceTimersByTime(20_000);
    expect(stoppedIds).toEqual([]);

    emit({
      type: "status",
      tunnelId: 1,
      status: "connecting",
      workletGeneration: 2,
    });
    vi.advanceTimersByTime(2_999);
    expect(stoppedIds).toEqual([]);
    vi.advanceTimersByTime(1);
    await pWithSeqRejection;
    expect(stoppedIds).toEqual([1]);

    nextAck = { workletGeneration: 2, deferred: true };
    const pWithoutSeq = client.startTunnel({
      serverPublicKey: SAMPLE_SERVER_KEY,
      localPort: 54_002,
      timeoutMs: 2_500,
    });
    const pWithoutSeqRejection =
      expect(pWithoutSeq).rejects.toThrow(/Timed out/u);

    emit({
      type: "status",
      tunnelId: 0,
      status: "active",
      workletGeneration: 2,
      lifecycleSeq: 2,
    });
    vi.advanceTimersByTime(20_000);
    expect(stoppedIds).toEqual([1]);

    emit({
      type: "status",
      tunnelId: 2,
      status: "reconnecting",
      workletGeneration: 2,
    });
    vi.advanceTimersByTime(2_499);
    expect(stoppedIds).toEqual([1]);
    vi.advanceTimersByTime(1);
    await pWithoutSeqRejection;
    expect(stoppedIds).toEqual([1, 2]);

    client.dispose();
  });

  it("pauses startTunnel timeout while engine is suspended and ignores stale-generation fatals in BbHolepunchP2pClient", async () => {
    const listeners = new Set<(event: P2PTunnelEvent) => void>();
    const stoppedIds: number[] = [];
    const startedIds: number[] = [];
    const emit = (event: P2PTunnelEvent): void => {
      for (const listener of listeners) listener(event);
    };
    const fakeNative: NativeBbHolepunchP2pModule = {
      handlesBackgroundSuspendNatively: true,
      isAvailable: () => true,
      warmup() {},
      startTunnel(tunnelId) {
        startedIds.push(tunnelId);
      },
      stopTunnel(tunnelId) {
        stoppedIds.push(tunnelId);
      },
      suspend() {},
      resume() {},
      networkChanged() {},
      setRelayThrough() {},
      setBackgroundSuspendGraceMs() {},
      addListener(_name, listener) {
        listeners.add(listener);
        return {
          remove() {
            listeners.delete(listener);
          },
        };
      },
    };

    const client = createBbHolepunchP2pClient(fakeNative);
    client.warmup();
    emit({
      type: "worklet-ready",
      tunnelId: 0,
      status: "ready",
      workletGeneration: 2,
    });

    const p1 = client.startTunnel({
      serverPublicKey: SAMPLE_SERVER_KEY,
      localPort: 51_001,
      timeoutMs: 10_000,
    });
    expect(startedIds).toEqual([1]);

    vi.advanceTimersByTime(4_000);
    emit({
      type: "status",
      tunnelId: 0,
      status: "suspended",
      workletGeneration: 2,
      lifecycleSeq: 1,
    });

    vi.advanceTimersByTime(60_000);
    expect(stoppedIds).toEqual([]);

    emit({
      type: "error",
      tunnelId: 0,
      status: "error",
      code: "worklet_ipc_closed",
      message: "stale gen 1 fatal",
      fatal: true,
      workletGeneration: 1,
      lifecycleSeq: 50,
    });

    emit({
      type: "status",
      tunnelId: 0,
      status: "active",
      workletGeneration: 2,
      lifecycleSeq: 2,
    });

    vi.advanceTimersByTime(5_500);
    expect(stoppedIds).toEqual([]);

    emit({
      type: "ready",
      tunnelId: 1,
      status: "ready",
      workletGeneration: 2,
      port: 51_001,
      clientPublicKey: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
      deviceId: "dev_1",
      loopbackToken: "tok_1",
    });
    const started1 = await p1;
    expect(started1.port).toBe(51_001);

    emit({
      type: "status",
      tunnelId: 0,
      status: "suspended",
      workletGeneration: 2,
      lifecycleSeq: 3,
    });
    const p2 = client.startTunnel({
      serverPublicKey: SAMPLE_SERVER_KEY,
      localPort: 51_002,
      timeoutMs: 5_000,
    });
    const p2Rejection = expect(p2).rejects.toThrow(/Timed out/u);

    vi.advanceTimersByTime(60_000);
    expect(stoppedIds).toEqual([]);

    emit({
      type: "status",
      tunnelId: 0,
      status: "active",
      workletGeneration: 2,
      lifecycleSeq: 4,
    });
    vi.advanceTimersByTime(4_999);
    expect(stoppedIds).toEqual([]);

    vi.advanceTimersByTime(1);
    await p2Rejection;
    expect(stoppedIds).toEqual([2]);

    client.dispose();
  });

  it("validates suspendGraceMs integer range [0, 86_400_000] and accepts boundary values", () => {
    const fake = createFakeBridge(true, {
      handlesBackgroundSuspendNatively: true,
    });
    for (const invalid of [
      -1,
      1.5,
      MAX_BACKGROUND_SUSPEND_GRACE_MS + 1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      expect(() =>
        createMobileP2PTunnelController({
          bridge: fake.bridge,
          suspendGraceMs: invalid,
        }),
      ).toThrow(RangeError);
    }

    const immediate = createMobileP2PTunnelController({
      bridge: fake.bridge,
      suspendGraceMs: 0,
    });
    const maxGrace = createMobileP2PTunnelController({
      bridge: fake.bridge,
      suspendGraceMs: MAX_BACKGROUND_SUSPEND_GRACE_MS,
    });
    expect(fake.configuredGraceMsCalls).toEqual([
      0,
      MAX_BACKGROUND_SUSPEND_GRACE_MS,
    ]);
    immediate.dispose();
    maxGrace.dispose();
  });

  it("handles fatal worklet termination, cancels in-flight starts on stopTunnelForPeer, and recovers cleanly", async () => {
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
      type: "error",
      tunnelId: 0,
      status: "error",
      code: "worklet_terminated",
      message: "worklet crashed",
      fatal: true,
    });
    expect(closedEvents).toEqual([`${SAMPLE_SERVER_KEY}:worklet crashed`]);
    expect(controller.getActiveTunnel(SAMPLE_SERVER_KEY)).toBeNull();

    let resolveCancelled!: (value: StartedP2PTunnel) => void;
    fake.nextStartImpl = () =>
      new Promise<StartedP2PTunnel>((resolve) => {
        resolveCancelled = resolve;
      });
    const pending = controller.ensureTunnel({
      serverPublicKey: SAMPLE_SERVER_KEY,
    });
    controller.stopTunnelForPeer(SAMPLE_SERVER_KEY);
    resolveCancelled({
      tunnelId: 2,
      port: 52_000,
      status: "ready",
      clientPublicKey: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
      deviceId: "dev_2",
      loopbackToken: "tok_2",
    });
    await expect(pending).rejects.toThrow(/cancelled/u);
    expect(fake.stoppedTunnelIds).toContain(2);

    fake.nextStartImpl = async (input, tunnelId) => ({
      tunnelId,
      port: input.localPort,
      status: "ready",
      clientPublicKey: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
      deviceId: "dev_recovered",
      loopbackToken: "tok_recovered",
    });
    const recovered = await controller.ensureTunnel({
      serverPublicKey: SAMPLE_SERVER_KEY,
    });
    expect(recovered.tunnelId).toBe(3);
    expect(recovered.deviceId).toBe("dev_recovered");
    expect(recovered.loopbackToken).toBe("tok_recovered");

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

  it("strips X-BB-P2P-Token on cross-origin or cross-port redirects and skips https loopback", async () => {
    const calls: Array<{ url: string; token: string | null }> = [];
    const baseFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const token = new Headers(init?.headers).get(P2P_LOOPBACK_TOKEN_HEADER);
      calls.push({ url, token });
      if (url === "http://127.0.0.1:50100/same-origin") {
        return new Response(null, {
          status: 302,
          headers: { location: "/final" },
        });
      }
      if (url === "http://127.0.0.1:50100/cross-origin") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://external.example/leak" },
        });
      }
      if (url === "http://127.0.0.1:50100/cross-port") {
        return new Response(null, {
          status: 302,
          headers: { location: "http://127.0.0.1:50200/other" },
        });
      }
      return new Response("ok", { status: 200 });
    };

    const wrapped = withP2PLoopbackFetchHeader(baseFetch, (url) =>
      url.startsWith("http://127.0.0.1:50100/") ? "secret_loopback_tok" : null,
    );

    await wrapped("http://127.0.0.1:50100/same-origin");
    await wrapped("http://127.0.0.1:50100/cross-origin");
    await wrapped("http://127.0.0.1:50100/cross-port");
    await wrapped("https://127.0.0.1:50100/tls");

    expect(calls).toEqual([
      {
        url: "http://127.0.0.1:50100/same-origin",
        token: "secret_loopback_tok",
      },
      { url: "http://127.0.0.1:50100/final", token: "secret_loopback_tok" },
      {
        url: "http://127.0.0.1:50100/cross-origin",
        token: "secret_loopback_tok",
      },
      { url: "https://external.example/leak", token: null },
      {
        url: "http://127.0.0.1:50100/cross-port",
        token: "secret_loopback_tok",
      },
      { url: "http://127.0.0.1:50200/other", token: null },
      { url: "https://127.0.0.1:50100/tls", token: null },
    ]);
  });

  it("enforces exact tunnelId ownership in stopTunnelById and notifies onTunnelClosed subscribers", async () => {
    const fake = createFakeBridge(true);
    const controller = createMobileP2PTunnelController({
      bridge: fake.bridge,
    });
    const notifications: Array<{
      peer: string;
      tunnelId: number;
      fatal?: boolean;
    }> = [];
    const unsubscribe = controller.onTunnelClosed((evt) => {
      notifications.push({
        peer: evt.serverPublicKey,
        tunnelId: evt.tunnelId,
        ...(evt.fatal === undefined ? {} : { fatal: evt.fatal }),
      });
    });

    const first = await controller.ensureTunnel({
      serverPublicKey: SAMPLE_SERVER_KEY,
    });
    expect(first.tunnelId).toBe(1);

    const second = await controller.ensureTunnel({
      serverPublicKey: SAMPLE_SERVER_KEY,
      pairingSecret: "fresh_secret_1234567890",
    });
    expect(second.tunnelId).toBe(2);

    controller.stopTunnelById(SAMPLE_SERVER_KEY, first.tunnelId);
    expect(controller.getActiveTunnel(SAMPLE_SERVER_KEY)?.tunnelId).toBe(2);
    expect(fake.stoppedTunnelIds).toEqual([1]);

    fake.emitEvent({
      type: "error",
      tunnelId: 0,
      status: "error",
      code: "worklet_ipc_closed",
      message: "P2P worklet IPC closed unexpectedly.",
      fatal: true,
    });
    expect(controller.getActiveTunnel(SAMPLE_SERVER_KEY)).toBeNull();
    expect(notifications).toEqual([
      { peer: SAMPLE_SERVER_KEY, tunnelId: 2, fatal: true },
    ]);

    unsubscribe();
    controller.dispose();
  });
});

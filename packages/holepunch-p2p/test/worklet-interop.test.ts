import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import * as b4a from "b4a";
import * as c from "compact-encoding";
import HyperDHT from "hyperdht";
import Protomux from "protomux";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { HolepunchP2PServer, TCP_MUX_PROTOCOL } from "../src/index.js";
import { LocalDhtNetwork } from "./harness/local-dht-network.js";

const require = createRequire(import.meta.url);
const WORKLET_CORE_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../apps/mobile/modules/bb-holepunch-p2p/worklet/core.js",
);

interface WorkletCoreModule {
  OP_WARMUP: number;
  OP_START_TUNNEL: number;
  OP_STOP_TUNNEL: number;
  OP_SUSPEND: number;
  OP_RESUME: number;
  OP_NETWORK_CHANGED: number;
  EVT_TUNNEL_READY: number;
  EVT_TUNNEL_STATUS: number;
  EVT_TUNNEL_ERROR: number;
  EVT_WORKLET_READY: number;
  LOOPBACK_TOKEN_HEADER: string;
  LOOPBACK_TOKEN_COOKIE: string;
  LOOPBACK_TOKEN_QUERY: string;
  peerCookiePrefixFromHex(peerHex: string): string;
  publicErrorMessage(code: string): string;
  encodeIpcFrame(
    b4aLib: typeof b4a,
    op: number,
    tunnelId: number,
    payload: Uint8Array,
  ): Uint8Array;
  createIpcFrameDecoder(
    b4aLib: typeof b4a,
    onFrame: (op: number, tunnelId: number, payload: Uint8Array) => void,
  ): (chunk: Uint8Array) => void;
  createWirePrimitives(
    b4aLib: typeof b4a,
    cLib: typeof c,
    protomuxCtor: typeof Protomux,
  ): {
    safeUintCodec: unknown;
    createIsolatedProtomux(stream: PassThrough): Protomux;
  };
  createTcpMultiplexer(
    wire: unknown,
    b4aLib: typeof b4a,
    options: {
      mux: Protomux;
      stream: PassThrough;
      onClose?: () => void;
    },
  ): {
    open(): void;
    whenOpen(): Promise<void>;
    attachOutboundSocket(
      socket: PassThrough,
      initialBytes?: Uint8Array,
    ): number | null;
    close(): void;
  };
  createWorkletEngine(options: {
    ipc: PassThrough;
    storageDir: string | null;
    bootstrap: readonly string[];
    dhtHost: string;
    onDialAttempt?: (tunnelId: number) => void;
    deps: {
      fs: typeof fs;
      path: typeof path;
      net: typeof net;
      crypto: typeof crypto;
      b4a: typeof b4a;
      c: typeof c;
      HyperDHT: typeof HyperDHT;
      Protomux: typeof Protomux;
    };
  }): {
    clientPublicKey: string;
    destroy(): Promise<void>;
  };
}

interface DecodedWorkletEvent {
  op: number;
  tunnelId: number;
  body: Record<string, unknown>;
}

function loadWorkletCoreWithoutGlobalProcess(): WorkletCoreModule {
  const source = fs.readFileSync(WORKLET_CORE_PATH, "utf8");
  const mod = { exports: {} as WorkletCoreModule };
  const sandbox = {
    module: mod,
    exports: mod.exports,
    Uint8Array,
    Array,
    Map,
    Set,
    Promise,
    Error,
    RangeError,
    TypeError,
    SyntaxError,
    ReferenceError,
    JSON,
    Math,
    Number,
    String,
    Boolean,
    Object,
    Date,
    RegExp,
    decodeURIComponent,
    setTimeout,
    clearTimeout,
    process: undefined,
  };
  vm.runInNewContext(source, sandbox, { filename: "worklet-core-bare-sim.js" });
  return mod.exports;
}

function createWorkletIpcHarness(
  core: WorkletCoreModule,
  storageDir: string,
  bootstrap: readonly string[],
  overrides?: {
    net?: typeof net;
    HyperDHT?: typeof HyperDHT;
    onDialAttempt?: (tunnelId: number) => void;
  },
) {
  const hostToWorklet = new PassThrough();
  const workletToHost = new PassThrough();
  const events: DecodedWorkletEvent[] = [];
  const waiters: Array<{
    fromIndex: number;
    predicate: (evt: DecodedWorkletEvent) => boolean;
    resolve: (evt: DecodedWorkletEvent) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  const decode = core.createIpcFrameDecoder(b4a, (op, tunnelId, payload) => {
    const body =
      payload.byteLength > 0
        ? (JSON.parse(b4a.toString(payload, "utf8")) as Record<string, unknown>)
        : {};
    const evt: DecodedWorkletEvent = { op, tunnelId, body };
    const idx = events.length;
    events.push(evt);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const waiter = waiters[i]!;
      if (idx >= waiter.fromIndex && waiter.predicate(evt)) {
        clearTimeout(waiter.timer);
        waiters.splice(i, 1);
        waiter.resolve(evt);
      }
    }
  });

  workletToHost.on("data", (chunk: Buffer) => {
    decode(chunk);
  });

  const workletIpc = new PassThrough();
  hostToWorklet.on("data", (chunk) => {
    workletIpc.emit("data", chunk);
  });
  const originalWrite = workletIpc.write.bind(workletIpc);
  workletIpc.write = ((chunk: unknown) => {
    workletToHost.write(chunk);
    return true;
  }) as typeof originalWrite;

  const engine = core.createWorkletEngine({
    ipc: workletIpc,
    storageDir,
    bootstrap,
    dhtHost: "127.0.0.1",
    ...(overrides?.onDialAttempt
      ? { onDialAttempt: overrides.onDialAttempt }
      : {}),
    deps: {
      fs,
      path,
      net: overrides?.net ?? net,
      crypto,
      b4a,
      c,
      HyperDHT: overrides?.HyperDHT ?? HyperDHT,
      Protomux,
    },
  });

  return {
    engine,
    events,
    cursor(): number {
      return events.length;
    },
    sendCommand(op: number, tunnelId: number, body?: Record<string, unknown>) {
      const payload =
        body === undefined
          ? b4a.alloc(0)
          : b4a.from(JSON.stringify(body), "utf8");
      hostToWorklet.write(core.encodeIpcFrame(b4a, op, tunnelId, payload));
    },
    waitForEvent(
      predicate: (evt: DecodedWorkletEvent) => boolean,
      fromIndex = 0,
      timeoutMs = 15_000,
    ): Promise<DecodedWorkletEvent> {
      for (let i = fromIndex; i < events.length; i += 1) {
        if (predicate(events[i]!)) {
          return Promise.resolve(events[i]!);
        }
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(
            new Error(
              `Timed out waiting for worklet IPC event (${timeoutMs}ms)`,
            ),
          );
        }, timeoutMs);
        waiters.push({ fromIndex, predicate, resolve, reject, timer });
      });
    },
    async destroy() {
      for (const waiter of waiters.splice(0)) {
        clearTimeout(waiter.timer);
      }
      await engine.destroy();
      hostToWorklet.destroy();
      workletToHost.destroy();
      workletIpc.destroy();
    },
  };
}

async function startBackendServer(): Promise<{
  port: number;
  requestCount(): number;
  lastWsUrl(): string | null;
  close(): Promise<void>;
}> {
  let requests = 0;
  let wsUrl: string | null = null;
  let addrPort = 0;
  const server = http.createServer((req, res) => {
    requests += 1;
    if (req.url === "/login") {
      res.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": [
          `bb_session_${addrPort}=session_for_${addrPort}; Path=/; HttpOnly; SameSite=Lax`,
        ],
      });
      res.end(JSON.stringify({ ok: true, serverPort: addrPort }));
      return;
    }
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          via: "worklet-p2p",
          serverPort: addrPort,
          tokenHeader: req.headers["x-bb-p2p-token"] ?? null,
          cookieHeader: req.headers.cookie ?? null,
        }),
      );
      return;
    }
    if (req.url === "/echo" && req.method === "POST") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(body);
      });
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  const wss = new WebSocketServer({ server, path: "/ws" });
  wss.on("connection", (ws, req) => {
    wsUrl = req.url ?? null;
    ws.on("message", (data, isBinary) => {
      ws.send(data, { binary: isBinary });
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Backend server failed to bind");
  }
  addrPort = addr.port;
  return {
    port: addr.port,
    requestCount: () => requests,
    lastWsUrl: () => wsUrl,
    async close() {
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("Android BareKit worklet <-> Phase 2 HolepunchP2PServer wire interop", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn().catch(() => {});
    }
  });

  it("fails closed on missing or unreadable keypair storage and persists 0600 identity without global process", () => {
    const bareCore = loadWorkletCoreWithoutGlobalProcess();
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bb-worklet-seed-"));
    cleanups.push(async () => {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    expect(() =>
      bareCore.createWorkletEngine({
        ipc: new PassThrough(),
        storageDir: null,
        bootstrap: [],
        dhtHost: "127.0.0.1",
        deps: { fs, path, net, crypto, b4a, c, HyperDHT, Protomux },
      }),
    ).toThrow(/storageDir is required/u);

    const unreadableDir = path.join(tmpRoot, "unreadable");
    fs.mkdirSync(path.join(unreadableDir, "bb-p2p-client-keypair.json"), {
      recursive: true,
    });
    expect(() =>
      bareCore.createWorkletEngine({
        ipc: new PassThrough(),
        storageDir: unreadableDir,
        bootstrap: [],
        dhtHost: "127.0.0.1",
        deps: { fs, path, net, crypto, b4a, c, HyperDHT, Protomux },
      }),
    ).toThrow(/Refusing to regenerate client P2P keypair/u);
  });

  it("pairs over bb/p2p-ctrl/v1, enforces loopback admission & cookie stripping, multiplexes HTTP + WS, reconnects after suspend/resume/networkChanged, and survives restart without global process", async () => {
    const core = loadWorkletCoreWithoutGlobalProcess();
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "bb-worklet-interop-"),
    );
    const serverDataDir = path.join(tmpRoot, "server");
    const mobileDataDir = path.join(tmpRoot, "mobile");
    fs.mkdirSync(serverDataDir, { recursive: true });
    fs.mkdirSync(mobileDataDir, { recursive: true });
    cleanups.push(async () => {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    const dhtNet = await LocalDhtNetwork.create();
    cleanups.push(() => dhtNet.destroy());

    const backend = await startBackendServer();
    cleanups.push(() => backend.close());

    const p2pServer = new HolepunchP2PServer({
      dataDir: serverDataDir,
      targetPort: backend.port,
      bootstrap: [dhtNet.bootstrapAddr],
      dhtHost: "127.0.0.1",
      heartbeatIntervalMs: 60_000,
    });
    await p2pServer.start();
    cleanups.push(() => p2pServer.stop());

    const worklet1 = createWorkletIpcHarness(core, mobileDataDir, [
      dhtNet.bootstrapAddr,
    ]);
    cleanups.push(() => worklet1.destroy());

    worklet1.sendCommand(core.OP_WARMUP, 0);
    const warmupEvt = await worklet1.waitForEvent(
      (evt) => evt.op === core.EVT_WORKLET_READY,
    );
    expect(warmupEvt.body.clientPublicKey).toBe(
      worklet1.engine.clientPublicKey,
    );

    const keypairFile = path.join(mobileDataDir, "bb-p2p-client-keypair.json");
    expect(fs.existsSync(keypairFile)).toBe(true);
    expect(fs.statSync(keypairFile).mode & 0o777).toBe(0o600);

    const offer = p2pServer.createPairingOffer({
      deviceName: "Pixel Test",
    });

    worklet1.sendCommand(core.OP_START_TUNNEL, 1, {
      serverPublicKey: p2pServer.publicKeyB64Url,
      pairingSecret: "invalid_secret_that_does_not_exist",
      localPort: 0,
      deviceName: "Test Android Phone",
    });
    const rejectedEvt = await worklet1.waitForEvent(
      (evt) => evt.tunnelId === 1 && evt.op === core.EVT_TUNNEL_ERROR,
    );
    expect(rejectedEvt.body.status).toBe("error");
    expect(rejectedEvt.body.code).toBe("invalid_token");
    expect(rejectedEvt.body.message).toBe(
      core.publicErrorMessage("invalid_token"),
    );
    expect(String(rejectedEvt.body.message)).not.toContain(
      "invalid_secret_that_does_not_exist",
    );

    const occupiedServer = net.createServer();
    await new Promise<void>((resolve) => {
      occupiedServer.listen(0, "127.0.0.1", () => resolve());
    });
    cleanups.push(
      () =>
        new Promise<void>((resolve) => occupiedServer.close(() => resolve())),
    );
    const occupiedAddr = occupiedServer.address();
    if (!occupiedAddr || typeof occupiedAddr === "string") {
      throw new Error("Failed to bind occupied test server");
    }

    worklet1.sendCommand(core.OP_START_TUNNEL, 2, {
      serverPublicKey: p2pServer.publicKeyB64Url,
      pairingSecret: offer.token.secret,
      localPort: occupiedAddr.port,
      deviceName: "Pixel Test",
    });
    const readyEvt = await worklet1.waitForEvent(
      (evt) => evt.tunnelId === 2 && evt.op === core.EVT_TUNNEL_READY,
    );
    const boundPort = Number(readyEvt.body.port);
    const loopbackToken = String(readyEvt.body.loopbackToken ?? "");
    expect(boundPort).toBeGreaterThan(0);
    expect(boundPort).not.toBe(occupiedAddr.port);
    expect(loopbackToken.length).toBeGreaterThanOrEqual(32);
    expect(readyEvt.body.status).toBe("ready");
    expect(readyEvt.body.clientPublicKey).toBe(worklet1.engine.clientPublicKey);
    expect(typeof readyEvt.body.deviceId).toBe("string");

    const raw403Response = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(boundPort, "127.0.0.1");
      const chunks: Buffer[] = [];
      sock.on("data", (chunk: Buffer) => chunks.push(chunk));
      sock.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      sock.on("error", reject);
      sock.write("GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
    });
    expect(raw403Response).toContain("HTTP/1.1 403 Forbidden");
    expect(raw403Response.endsWith("\r\n\r\nForbidden")).toBe(true);

    const wrongTokRes = await fetch(`http://127.0.0.1:${boundPort}/health`, {
      headers: { [core.LOOPBACK_TOKEN_HEADER]: "wrong-token" },
    });
    expect(wrongTokRes.status).toBe(403);
    expect(backend.requestCount()).toBe(0);

    const healthRes = await fetch(`http://127.0.0.1:${boundPort}/health`, {
      headers: {
        [core.LOOPBACK_TOKEN_HEADER]: loopbackToken,
      },
    });
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({
      ok: true,
      via: "worklet-p2p",
      serverPort: backend.port,
      tokenHeader: null,
      cookieHeader: null,
    });

    const requestsBeforePipeline = backend.requestCount();
    const pipelinedRaw = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(boundPort, "127.0.0.1");
      const chunks: Buffer[] = [];
      sock.on("data", (chunk: Buffer) => chunks.push(chunk));
      sock.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      sock.on("error", reject);
      sock.write(
        `GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n${core.LOOPBACK_TOKEN_HEADER}: ${loopbackToken}\r\n\r\n` +
          "GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
      );
    });
    expect(pipelinedRaw).toContain("HTTP/1.1 200 OK");
    expect(pipelinedRaw.toLowerCase()).toContain("connection: close");
    expect(backend.requestCount()).toBe(requestsBeforePipeline + 1);

    const peerAHex = b4a.toString(p2pServer.publicKey, "hex");
    const peerAPrefix = core.peerCookiePrefixFromHex(peerAHex);
    const loginResA = await fetch(`http://127.0.0.1:${boundPort}/login`, {
      headers: { [core.LOOPBACK_TOKEN_HEADER]: loopbackToken },
    });
    expect(loginResA.status).toBe(200);
    const setCookieA = loginResA.headers.get("set-cookie") ?? "";
    expect(setCookieA).toContain(
      `${peerAPrefix}bb_session_${backend.port}=session_for_${backend.port}`,
    );

    const serverBDataDir = path.join(tmpRoot, "server-b");
    fs.mkdirSync(serverBDataDir, { recursive: true });
    const backendB = await startBackendServer();
    cleanups.push(() => backendB.close());
    const p2pServerB = new HolepunchP2PServer({
      dataDir: serverBDataDir,
      targetPort: backendB.port,
      bootstrap: [dhtNet.bootstrapAddr],
      dhtHost: "127.0.0.1",
      heartbeatIntervalMs: 60_000,
    });
    await p2pServerB.start();
    cleanups.push(() => p2pServerB.stop());
    const offerB = p2pServerB.createPairingOffer({ deviceName: "Pixel Test" });
    worklet1.sendCommand(core.OP_START_TUNNEL, 20, {
      serverPublicKey: p2pServerB.publicKeyB64Url,
      pairingSecret: offerB.token.secret,
      localPort: 0,
      deviceName: "Pixel Test",
    });
    const readyEvtB = await worklet1.waitForEvent(
      (evt) => evt.tunnelId === 20 && evt.op === core.EVT_TUNNEL_READY,
    );
    const boundPortB = Number(readyEvtB.body.port);
    const loopbackTokenB = String(readyEvtB.body.loopbackToken ?? "");
    const peerBHex = b4a.toString(p2pServerB.publicKey, "hex");
    const peerBPrefix = core.peerCookiePrefixFromHex(peerBHex);
    expect(peerAPrefix).not.toBe(peerBPrefix);

    const loginResB = await fetch(`http://127.0.0.1:${boundPortB}/login`, {
      headers: { [core.LOOPBACK_TOKEN_HEADER]: loopbackTokenB },
    });
    expect(loginResB.status).toBe(200);
    expect(loginResB.headers.get("set-cookie") ?? "").toContain(
      `${peerBPrefix}bb_session_${backendB.port}=session_for_${backendB.port}`,
    );

    const sharedJarForA = [
      `${core.LOOPBACK_TOKEN_COOKIE}=${loopbackToken}`,
      `${peerAPrefix}bb_session_${backend.port}=session_for_${backend.port}`,
      `${peerBPrefix}bb_session_${backendB.port}=session_for_${backendB.port}`,
      `bb_session_${backend.port}=unscoped_forged`,
    ].join("; ");
    const cookieScopedResA = await fetch(
      `http://127.0.0.1:${boundPort}/health`,
      { headers: { cookie: sharedJarForA } },
    );
    expect(cookieScopedResA.status).toBe(200);
    expect(await cookieScopedResA.json()).toEqual({
      ok: true,
      via: "worklet-p2p",
      serverPort: backend.port,
      tokenHeader: null,
      cookieHeader: `bb_session_${backend.port}=session_for_${backend.port}`,
    });

    const sharedJarForB = [
      `${core.LOOPBACK_TOKEN_COOKIE}=${loopbackTokenB}`,
      `${peerAPrefix}bb_session_${backend.port}=session_for_${backend.port}`,
      `${peerBPrefix}bb_session_${backendB.port}=session_for_${backendB.port}`,
      `bb_session_${backendB.port}=unscoped_forged`,
    ].join("; ");
    const cookieScopedResB = await fetch(
      `http://127.0.0.1:${boundPortB}/health`,
      { headers: { cookie: sharedJarForB } },
    );
    expect(cookieScopedResB.status).toBe(200);
    expect(await cookieScopedResB.json()).toEqual({
      ok: true,
      via: "worklet-p2p",
      serverPort: backendB.port,
      tokenHeader: null,
      cookieHeader: `bb_session_${backendB.port}=session_for_${backendB.port}`,
    });

    worklet1.sendCommand(core.OP_STOP_TUNNEL, 20);
    await worklet1.waitForEvent(
      (evt) =>
        evt.tunnelId === 20 &&
        evt.op === core.EVT_TUNNEL_STATUS &&
        evt.body.status === "closed",
    );

    const binaryPayload = crypto.randomBytes(128 * 1024);
    const echoRes = await fetch(`http://127.0.0.1:${boundPort}/echo`, {
      method: "POST",
      headers: { [core.LOOPBACK_TOKEN_HEADER]: loopbackToken },
      body: binaryPayload,
    });
    expect(echoRes.status).toBe(200);
    const echoed = Buffer.from(await echoRes.arrayBuffer());
    expect(echoed.equals(binaryPayload)).toBe(true);

    const wsEchoed = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${boundPort}/ws?${core.LOOPBACK_TOKEN_QUERY}=${encodeURIComponent(loopbackToken)}&ticket=ok123`,
      );
      ws.once("open", () => ws.send("hello-from-android-worklet"));
      ws.once("message", (data) => {
        ws.close();
        resolve(data.toString());
      });
      ws.once("error", reject);
    });
    expect(wsEchoed).toBe("hello-from-android-worklet");
    expect(backend.lastWsUrl()).toBe("/ws?ticket=ok123");

    const beforeSuspend = worklet1.cursor();
    worklet1.sendCommand(core.OP_SUSPEND, 0);
    await worklet1.waitForEvent(
      (evt) =>
        evt.tunnelId === 2 &&
        evt.op === core.EVT_TUNNEL_STATUS &&
        evt.body.status === "suspended",
      beforeSuspend,
    );

    const beforeResume = worklet1.cursor();
    worklet1.sendCommand(core.OP_RESUME, 0);
    const resumedReady = await worklet1.waitForEvent(
      (evt) => evt.tunnelId === 2 && evt.op === core.EVT_TUNNEL_READY,
      beforeResume,
    );
    expect(Number(resumedReady.body.port)).toBe(boundPort);

    const afterResumeHealth = await fetch(
      `http://127.0.0.1:${boundPort}/health`,
      { headers: { [core.LOOPBACK_TOKEN_HEADER]: loopbackToken } },
    );
    expect(afterResumeHealth.status).toBe(200);

    const beforeNetChange = worklet1.cursor();
    worklet1.sendCommand(core.OP_NETWORK_CHANGED, 0);
    const afterNetChangeReady = await worklet1.waitForEvent(
      (evt) => evt.tunnelId === 2 && evt.op === core.EVT_TUNNEL_READY,
      beforeNetChange,
    );
    expect(Number(afterNetChangeReady.body.port)).toBe(boundPort);

    const afterNetChangeHealth = await fetch(
      `http://127.0.0.1:${boundPort}/health`,
      { headers: { [core.LOOPBACK_TOKEN_HEADER]: loopbackToken } },
    );
    expect(afterNetChangeHealth.status).toBe(200);

    const beforeStop = worklet1.cursor();
    worklet1.sendCommand(core.OP_STOP_TUNNEL, 2);
    await worklet1.waitForEvent(
      (evt) =>
        evt.tunnelId === 2 &&
        evt.op === core.EVT_TUNNEL_STATUS &&
        evt.body.status === "closed",
      beforeStop,
    );
    await worklet1.destroy();

    const worklet2 = createWorkletIpcHarness(core, mobileDataDir, [
      dhtNet.bootstrapAddr,
    ]);
    cleanups.push(() => worklet2.destroy());
    expect(worklet2.engine.clientPublicKey).toBe(
      worklet1.engine.clientPublicKey,
    );

    worklet2.sendCommand(core.OP_START_TUNNEL, 3, {
      serverPublicKey: p2pServer.publicKeyB64Url,
      localPort: 0,
    });
    const reconnectedEvt = await worklet2.waitForEvent(
      (evt) => evt.tunnelId === 3 && evt.op === core.EVT_TUNNEL_READY,
    );
    const reconnectedPort = Number(reconnectedEvt.body.port);
    const reconnectedToken = String(reconnectedEvt.body.loopbackToken ?? "");
    expect(reconnectedPort).toBeGreaterThan(0);

    const healthRes2 = await fetch(
      `http://127.0.0.1:${reconnectedPort}/health`,
      { headers: { [core.LOOPBACK_TOKEN_HEADER]: reconnectedToken } },
    );
    expect(healthRes2.status).toBe(200);
  });

  it("tears down affected local socket and mux channel on remote duplicate OPEN protocol violation", async () => {
    const core = require(WORKLET_CORE_PATH) as WorkletCoreModule;
    const wire = core.createWirePrimitives(b4a, c, Protomux);

    let serverTransport!: net.Socket;
    const accepted = new Promise<void>((resolve) => {
      const srv = net.createServer((sock) => {
        serverTransport = sock;
        sock.on("error", () => {});
        resolve();
      });
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address() as net.AddressInfo;
        clientTransport = net.connect(addr.port, "127.0.0.1");
        clientTransport.on("error", () => {});
      });
      cleanups.push(() => new Promise<void>((res) => srv.close(() => res())));
    });
    let clientTransport!: net.Socket;
    await accepted;
    cleanups.push(async () => {
      clientTransport.destroy();
      serverTransport.destroy();
    });

    const clientMux = wire.createIsolatedProtomux(
      clientTransport as unknown as PassThrough,
    );
    const serverMux = wire.createIsolatedProtomux(
      serverTransport as unknown as PassThrough,
    );

    let resolveMuxClosed!: () => void;
    const muxClosedPromise = new Promise<void>((resolve) => {
      resolveMuxClosed = resolve;
    });
    let muxClosed = false;
    const tcpMux = core.createTcpMultiplexer(wire, b4a, {
      mux: clientMux,
      stream: clientTransport as unknown as PassThrough,
      onClose: () => {
        muxClosed = true;
        resolveMuxClosed();
      },
    });

    let resolveServerOpen!: () => void;
    const serverOpened = new Promise<void>((resolve) => {
      resolveServerOpen = resolve;
    });
    const serverChannel = serverMux.createChannel({
      protocol: TCP_MUX_PROTOCOL,
      unique: true,
      handshake: wire.safeUintCodec as never,
      onopen: () => {
        resolveServerOpen();
      },
    });
    if (!serverChannel) throw new Error("Failed to create server test channel");
    const serverOpenMsg = serverChannel.addMessage({
      encoding: wire.safeUintCodec as never,
    });
    serverChannel.open(1);
    tcpMux.open();
    await Promise.all([tcpMux.whenOpen(), serverOpened]);

    const localSocket = new PassThrough();
    let localSocketClosed = false;
    localSocket.on("close", () => {
      localSocketClosed = true;
    });
    const streamId = tcpMux.attachOutboundSocket(localSocket);
    expect(streamId).toBe(1);

    serverOpenMsg.send(1);
    await muxClosedPromise;
    expect(localSocket.destroyed || localSocketClosed).toBe(true);
    expect(muxClosed).toBe(true);
  });

  it("keeps DHT suspended across queued start/network-changed and completes first-time pairing on resume", async () => {
    const core = loadWorkletCoreWithoutGlobalProcess();
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "bb-worklet-suspend-"),
    );
    const serverDataDir = path.join(tmpRoot, "server");
    const mobileDataDir = path.join(tmpRoot, "mobile");
    fs.mkdirSync(serverDataDir, { recursive: true });
    fs.mkdirSync(mobileDataDir, { recursive: true });
    cleanups.push(async () => {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    const dhtNet = await LocalDhtNetwork.create();
    cleanups.push(() => dhtNet.destroy());

    const backend = await startBackendServer();
    cleanups.push(() => backend.close());

    const p2pServer = new HolepunchP2PServer({
      dataDir: serverDataDir,
      targetPort: backend.port,
      bootstrap: [dhtNet.bootstrapAddr],
      dhtHost: "127.0.0.1",
      heartbeatIntervalMs: 60_000,
    });
    await p2pServer.start();
    cleanups.push(() => p2pServer.stop());

    const worklet = createWorkletIpcHarness(core, mobileDataDir, [
      dhtNet.bootstrapAddr,
    ]);
    cleanups.push(() => worklet.destroy());

    worklet.sendCommand(core.OP_WARMUP, 0);
    await worklet.waitForEvent((evt) => evt.op === core.EVT_WORKLET_READY);

    const offer = p2pServer.createPairingOffer({
      deviceName: "Suspended Pixel",
    });

    worklet.sendCommand(core.OP_START_TUNNEL, 1, {
      serverPublicKey: p2pServer.publicKeyB64Url,
      pairingSecret: offer.token.secret,
      localPort: 0,
      deviceName: "Suspended Pixel",
    });
    worklet.sendCommand(core.OP_SUSPEND, 0);

    await worklet.waitForEvent(
      (evt) =>
        evt.tunnelId === 1 &&
        evt.op === core.EVT_TUNNEL_STATUS &&
        evt.body.status === "suspended",
    );

    worklet.sendCommand(core.OP_NETWORK_CHANGED, 0);
    await new Promise((resolve) => setTimeout(resolve, 350));

    const prematureReady = worklet.events.some(
      (evt) => evt.tunnelId === 1 && evt.op === core.EVT_TUNNEL_READY,
    );
    const prematureError = worklet.events.some(
      (evt) => evt.tunnelId === 1 && evt.op === core.EVT_TUNNEL_ERROR,
    );
    expect(prematureReady).toBe(false);
    expect(prematureError).toBe(false);

    const beforeResume = worklet.cursor();
    worklet.sendCommand(core.OP_RESUME, 0);
    const readyEvt = await worklet.waitForEvent(
      (evt) => evt.tunnelId === 1 && evt.op === core.EVT_TUNNEL_READY,
      beforeResume,
    );
    const port = Number(readyEvt.body.port);
    const token = String(readyEvt.body.loopbackToken ?? "");
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { [core.LOOPBACK_TOKEN_HEADER]: token },
    });
    expect(res.status).toBe(200);
  });

  it("handles duplicate OP_SUSPEND, back-to-back OP_RESUME, and queued OP_RESUME+OP_START_TUNNEL with exact dial counts and server connection transitions", async () => {
    const core = loadWorkletCoreWithoutGlobalProcess();
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "bb-worklet-idempotent-"),
    );
    const serverDataDir = path.join(tmpRoot, "server");
    const mobileDataDir = path.join(tmpRoot, "mobile");
    fs.mkdirSync(serverDataDir, { recursive: true });
    fs.mkdirSync(mobileDataDir, { recursive: true });
    cleanups.push(async () => {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    const dhtNet = await LocalDhtNetwork.create();
    cleanups.push(() => dhtNet.destroy());

    const backend = await startBackendServer();
    cleanups.push(() => backend.close());

    const p2pServer = new HolepunchP2PServer({
      dataDir: serverDataDir,
      targetPort: backend.port,
      bootstrap: [dhtNet.bootstrapAddr],
      dhtHost: "127.0.0.1",
      heartbeatIntervalMs: 60_000,
    });
    await p2pServer.start();
    cleanups.push(() => p2pServer.stop());

    let dialEntryCount = 0;
    let connectDialCount = 0;
    const InstrumentedHyperDHT = class extends HyperDHT {
      override connect(
        ...args: Parameters<HyperDHT["connect"]>
      ): ReturnType<HyperDHT["connect"]> {
        connectDialCount += 1;
        return super.connect(...args);
      }
    } as typeof HyperDHT;

    const waitForCondition = async (
      predicate: () => boolean,
      label: string,
      timeoutMs = 10_000,
    ): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate()) {
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for ${label}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };

    const worklet = createWorkletIpcHarness(
      core,
      mobileDataDir,
      [dhtNet.bootstrapAddr],
      {
        HyperDHT: InstrumentedHyperDHT,
        onDialAttempt: () => {
          dialEntryCount += 1;
        },
      },
    );
    cleanups.push(() => worklet.destroy());

    worklet.sendCommand(core.OP_WARMUP, 0);
    await worklet.waitForEvent((evt) => evt.op === core.EVT_WORKLET_READY);

    const offer = p2pServer.createPairingOffer({
      deviceName: "Idempotent Pixel",
    });

    worklet.sendCommand(core.OP_START_TUNNEL, 1, {
      serverPublicKey: p2pServer.publicKeyB64Url,
      pairingSecret: offer.token.secret,
      localPort: 0,
      deviceName: "Idempotent Pixel",
    });
    const initialReady = await worklet.waitForEvent(
      (evt) => evt.tunnelId === 1 && evt.op === core.EVT_TUNNEL_READY,
    );
    const port = Number(initialReady.body.port);
    const token = String(initialReady.body.loopbackToken ?? "");
    expect(dialEntryCount).toBe(1);
    expect(connectDialCount).toBe(1);
    await waitForCondition(
      () => p2pServer.activeConnectionCount === 1,
      "initial activeConnectionCount === 1",
    );

    const beforeDoubleSuspend = worklet.cursor();
    worklet.sendCommand(core.OP_SUSPEND, 0, { lifecycleSeq: 1 });
    worklet.sendCommand(core.OP_SUSPEND, 0, { lifecycleSeq: 2 });
    await worklet.waitForEvent(
      (evt) =>
        evt.tunnelId === 0 &&
        evt.op === core.EVT_TUNNEL_STATUS &&
        evt.body.status === "suspended" &&
        evt.body.lifecycleSeq === 2,
      beforeDoubleSuspend,
    );
    await waitForCondition(
      () => p2pServer.activeConnectionCount === 0,
      "suspended activeConnectionCount === 0",
    );

    const suspendedTunnelEvents = worklet.events
      .slice(beforeDoubleSuspend)
      .filter(
        (evt) =>
          evt.tunnelId === 1 &&
          evt.op === core.EVT_TUNNEL_STATUS &&
          evt.body.status === "suspended",
      );
    expect(suspendedTunnelEvents).toHaveLength(1);
    expect(dialEntryCount).toBe(1);
    expect(connectDialCount).toBe(1);

    const beforeDoubleResume = worklet.cursor();
    const dialEntriesBeforeDoubleResume = dialEntryCount;
    const dialsBeforeDoubleResume = connectDialCount;
    worklet.sendCommand(core.OP_RESUME, 0, { lifecycleSeq: 3 });
    worklet.sendCommand(core.OP_RESUME, 0, { lifecycleSeq: 4 });
    await Promise.all([
      worklet.waitForEvent(
        (evt) => evt.tunnelId === 1 && evt.op === core.EVT_TUNNEL_READY,
        beforeDoubleResume,
      ),
      worklet.waitForEvent(
        (evt) =>
          evt.tunnelId === 0 &&
          evt.op === core.EVT_TUNNEL_STATUS &&
          evt.body.status === "active" &&
          evt.body.lifecycleSeq === 4,
        beforeDoubleResume,
      ),
    ]);
    await waitForCondition(
      () => p2pServer.activeConnectionCount === 1,
      "resumed activeConnectionCount === 1",
    );

    expect(dialEntryCount - dialEntriesBeforeDoubleResume).toBe(1);
    expect(connectDialCount - dialsBeforeDoubleResume).toBe(1);
    const readyAfterDoubleResume = worklet.events
      .slice(beforeDoubleResume)
      .filter((evt) => evt.tunnelId === 1 && evt.op === core.EVT_TUNNEL_READY);
    expect(readyAfterDoubleResume).toHaveLength(1);

    const beforeThirdResume = worklet.cursor();
    const dialEntriesBeforeThirdResume = dialEntryCount;
    const dialsBeforeThirdResume = connectDialCount;
    worklet.sendCommand(core.OP_RESUME, 0, { lifecycleSeq: 5 });
    await worklet.waitForEvent(
      (evt) =>
        evt.tunnelId === 0 &&
        evt.op === core.EVT_TUNNEL_STATUS &&
        evt.body.status === "active" &&
        evt.body.lifecycleSeq === 5,
      beforeThirdResume,
    );
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { [core.LOOPBACK_TOKEN_HEADER]: token },
    });
    expect(res.status).toBe(200);
    expect(dialEntryCount).toBe(dialEntriesBeforeThirdResume);
    expect(connectDialCount).toBe(dialsBeforeThirdResume);
    expect(
      worklet.events
        .slice(beforeThirdResume)
        .filter(
          (evt) => evt.tunnelId === 1 && evt.op === core.EVT_TUNNEL_READY,
        ),
    ).toHaveLength(0);

    const beforeSuspendForRace = worklet.cursor();
    worklet.sendCommand(core.OP_SUSPEND, 0, { lifecycleSeq: 6 });
    await worklet.waitForEvent(
      (evt) =>
        evt.tunnelId === 0 &&
        evt.op === core.EVT_TUNNEL_STATUS &&
        evt.body.status === "suspended" &&
        evt.body.lifecycleSeq === 6,
      beforeSuspendForRace,
    );
    await waitForCondition(
      () => p2pServer.activeConnectionCount === 0,
      "pre-race activeConnectionCount === 0",
    );

    const beforeResumeAndStart = worklet.cursor();
    const dialEntriesBeforeResumeAndStart = dialEntryCount;
    const dialsBeforeResumeAndStart = connectDialCount;
    worklet.sendCommand(core.OP_RESUME, 0, { lifecycleSeq: 7 });
    worklet.sendCommand(core.OP_START_TUNNEL, 2, {
      serverPublicKey: p2pServer.publicKeyB64Url,
      localPort: 0,
    });
    await Promise.all([
      worklet.waitForEvent(
        (evt) => evt.tunnelId === 1 && evt.op === core.EVT_TUNNEL_READY,
        beforeResumeAndStart,
      ),
      worklet.waitForEvent(
        (evt) => evt.tunnelId === 2 && evt.op === core.EVT_TUNNEL_READY,
        beforeResumeAndStart,
      ),
    ]);
    await waitForCondition(
      () => p2pServer.activeConnectionCount === 2,
      "dual-tunnel activeConnectionCount === 2",
    );
    expect(dialEntryCount - dialEntriesBeforeResumeAndStart).toBe(2);
    expect(connectDialCount - dialsBeforeResumeAndStart).toBe(2);
  });

  it("performs exactly 1 loopback bind and emits port > 0 when OP_SUSPEND and OP_NETWORK_CHANGED race an in-flight bind", async () => {
    const core = loadWorkletCoreWithoutGlobalProcess();
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "bb-worklet-bind-race-"),
    );
    const serverDataDir = path.join(tmpRoot, "server");
    const mobileDataDir = path.join(tmpRoot, "mobile");
    fs.mkdirSync(serverDataDir, { recursive: true });
    fs.mkdirSync(mobileDataDir, { recursive: true });
    cleanups.push(async () => {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    const dhtNet = await LocalDhtNetwork.create();
    cleanups.push(() => dhtNet.destroy());

    const backend = await startBackendServer();
    cleanups.push(() => backend.close());

    const p2pServer = new HolepunchP2PServer({
      dataDir: serverDataDir,
      targetPort: backend.port,
      bootstrap: [dhtNet.bootstrapAddr],
      dhtHost: "127.0.0.1",
      heartbeatIntervalMs: 60_000,
    });
    await p2pServer.start();
    cleanups.push(() => p2pServer.stop());

    let resolveListenReached!: () => void;
    const listenReached = new Promise<void>((resolve) => {
      resolveListenReached = resolve;
    });
    let releaseFirstListen!: () => void;
    const firstListenGate = new Promise<void>((resolve) => {
      releaseFirstListen = resolve;
    });
    let resolveFirstListenCompleted!: () => void;
    const firstListenCompleted = new Promise<void>((resolve) => {
      resolveFirstListenCompleted = resolve;
    });
    let loopbackBindCount = 0;

    const gatedNet = {
      ...net,
      createServer: ((...createArgs: Parameters<typeof net.createServer>) => {
        const server = net.createServer(...createArgs);
        loopbackBindCount += 1;
        if (loopbackBindCount === 1) {
          const originalListen = server.listen.bind(server);
          server.listen = ((...listenArgs: unknown[]) => {
            server.once("listening", () => {
              resolveFirstListenCompleted();
            });
            resolveListenReached();
            void firstListenGate.then(() => {
              (originalListen as (...args: unknown[]) => net.Server)(
                ...listenArgs,
              );
            });
            return server;
          }) as typeof server.listen;
        }
        return server;
      }) as typeof net.createServer,
    };

    const worklet = createWorkletIpcHarness(
      core,
      mobileDataDir,
      [dhtNet.bootstrapAddr],
      { net: gatedNet },
    );
    cleanups.push(() => worklet.destroy());

    worklet.sendCommand(core.OP_WARMUP, 0);
    await worklet.waitForEvent((evt) => evt.op === core.EVT_WORKLET_READY);

    const offer = p2pServer.createPairingOffer({
      deviceName: "Bind Race Pixel",
    });

    worklet.sendCommand(core.OP_START_TUNNEL, 1, {
      serverPublicKey: p2pServer.publicKeyB64Url,
      pairingSecret: offer.token.secret,
      localPort: 0,
      deviceName: "Bind Race Pixel",
    });

    await listenReached;
    const beforeSuspend = worklet.cursor();
    worklet.sendCommand(core.OP_SUSPEND, 0, { lifecycleSeq: 1 });
    worklet.sendCommand(core.OP_NETWORK_CHANGED, 0);
    await worklet.waitForEvent(
      (evt) =>
        evt.tunnelId === 0 &&
        evt.op === core.EVT_TUNNEL_STATUS &&
        evt.body.status === "suspended" &&
        evt.body.lifecycleSeq === 1,
      beforeSuspend,
    );

    releaseFirstListen();
    await firstListenCompleted;

    const beforeResume = worklet.cursor();
    worklet.sendCommand(core.OP_RESUME, 0, { lifecycleSeq: 2 });
    const resumedReady = await worklet.waitForEvent(
      (evt) => evt.tunnelId === 1 && evt.op === core.EVT_TUNNEL_READY,
      beforeResume,
    );
    const boundPort = Number(resumedReady.body.port);
    const loopbackToken = String(resumedReady.body.loopbackToken ?? "");
    expect(loopbackBindCount).toBe(1);
    expect(boundPort).toBeGreaterThan(0);

    const healthRes = await fetch(`http://127.0.0.1:${boundPort}/health`, {
      headers: { [core.LOOPBACK_TOKEN_HEADER]: loopbackToken },
    });
    expect(healthRes.status).toBe(200);
  });
});

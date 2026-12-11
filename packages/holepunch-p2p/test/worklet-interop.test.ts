import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import * as b4a from "b4a";
import * as c from "compact-encoding";
import HyperDHT from "hyperdht";
import Protomux from "protomux";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { HolepunchP2PServer } from "../src/index.js";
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
  createWorkletEngine(options: {
    ipc: PassThrough;
    storageDir: string;
    bootstrap: readonly string[];
    dhtHost: string;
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

function createWorkletIpcHarness(
  core: WorkletCoreModule,
  storageDir: string,
  bootstrap: readonly string[],
) {
  const hostToWorklet = new PassThrough();
  const workletToHost = new PassThrough();
  const events: DecodedWorkletEvent[] = [];
  const waiters: Array<{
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
    events.push(evt);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const waiter = waiters[i]!;
      if (waiter.predicate(evt)) {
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
    deps: {
      fs,
      path,
      net,
      crypto,
      b4a,
      c,
      HyperDHT,
      Protomux,
    },
  });

  return {
    engine,
    events,
    sendCommand(op: number, tunnelId: number, body?: Record<string, unknown>) {
      const payload =
        body === undefined
          ? b4a.alloc(0)
          : b4a.from(JSON.stringify(body), "utf8");
      hostToWorklet.write(core.encodeIpcFrame(b4a, op, tunnelId, payload));
    },
    waitForEvent(
      predicate: (evt: DecodedWorkletEvent) => boolean,
      timeoutMs = 15_000,
    ): Promise<DecodedWorkletEvent> {
      const existing = events.find(predicate);
      if (existing) {
        return Promise.resolve(existing);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(
            new Error(
              `Timed out waiting for worklet IPC event (${timeoutMs}ms)`,
            ),
          );
        }, timeoutMs);
        waiters.push({ predicate, resolve, reject, timer });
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
  close(): Promise<void>;
}> {
  const server = http.createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, via: "worklet-p2p" }));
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
  wss.on("connection", (ws) => {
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
  return {
    port: addr.port,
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

  it("pairs over bb/p2p-ctrl/v1, multiplexes HTTP + WS over bb/p2p-tcp/v1, falls back on EADDRINUSE, and reconnects with persisted keypair", async () => {
    const core = require(WORKLET_CORE_PATH) as WorkletCoreModule;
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
    const keypairMode = fs.statSync(keypairFile).mode & 0o777;
    expect(keypairMode).toBe(0o600);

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

    const offer = p2pServer.createPairingOffer({
      deviceName: "Pixel Test",
    });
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
    expect(boundPort).toBeGreaterThan(0);
    expect(boundPort).not.toBe(occupiedAddr.port);
    expect(readyEvt.body.status).toBe("ready");
    expect(readyEvt.body.clientPublicKey).toBe(worklet1.engine.clientPublicKey);
    expect(typeof readyEvt.body.deviceId).toBe("string");

    const healthRes = await fetch(`http://127.0.0.1:${boundPort}/health`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ ok: true, via: "worklet-p2p" });

    const binaryPayload = crypto.randomBytes(128 * 1024);
    const echoRes = await fetch(`http://127.0.0.1:${boundPort}/echo`, {
      method: "POST",
      body: binaryPayload,
    });
    expect(echoRes.status).toBe(200);
    const echoed = Buffer.from(await echoRes.arrayBuffer());
    expect(echoed.equals(binaryPayload)).toBe(true);

    const wsEchoed = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${boundPort}/ws`);
      ws.once("open", () => ws.send("hello-from-android-worklet"));
      ws.once("message", (data) => {
        ws.close();
        resolve(data.toString());
      });
      ws.once("error", reject);
    });
    expect(wsEchoed).toBe("hello-from-android-worklet");

    worklet1.sendCommand(core.OP_SUSPEND, 0);
    worklet1.sendCommand(core.OP_RESUME, 0);
    worklet1.sendCommand(core.OP_NETWORK_CHANGED, 0);
    worklet1.sendCommand(core.OP_STOP_TUNNEL, 2);
    await worklet1.waitForEvent(
      (evt) =>
        evt.tunnelId === 2 &&
        evt.op === core.EVT_TUNNEL_STATUS &&
        evt.body.status === "closed",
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
    expect(reconnectedPort).toBeGreaterThan(0);

    const healthRes2 = await fetch(
      `http://127.0.0.1:${reconnectedPort}/health`,
    );
    expect(healthRes2.status).toBe(200);
    expect(await healthRes2.json()).toEqual({ ok: true, via: "worklet-p2p" });
  });
});

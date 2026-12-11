import { createHash, randomBytes } from "node:crypto";
import http, { type Server as HttpServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import {
  decodePairingUri,
  deriveEd25519KeypairFromSeed,
  HolepunchP2PAuthError,
  HolepunchP2PClient,
  HolepunchP2PServer,
} from "../src/index.js";
import { LocalDhtNetwork } from "./harness/local-dht-network.js";
import { AsyncQueue, AsyncSignal } from "./harness/readiness-barriers.js";

const RANGE_PAYLOAD_BYTES = 180_000;
const RANGE_PAYLOAD = randomBytes(RANGE_PAYLOAD_BYTES);

interface TargetHttpWsServer {
  port: number;
  close(): Promise<void>;
}

async function startTargetHttpWsServer(): Promise<TargetHttpWsServer> {
  const httpServer: HttpServer = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/api/v1/echo-headers") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          host: req.headers.host ?? null,
          custom: req.headers["x-test-header"] ?? null,
          seq: url.searchParams.get("seq"),
        }),
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/v1/echo-body") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            host: req.headers.host ?? null,
            body,
          }),
        );
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/v1/range-file") {
      const rangeHeader = req.headers.range;
      if (typeof rangeHeader === "string" && rangeHeader.startsWith("bytes=")) {
        const [startStr, endStr] = rangeHeader
          .slice("bytes=".length)
          .split("-");
        const start = Number.parseInt(startStr ?? "0", 10);
        const end =
          endStr && endStr.length > 0
            ? Math.min(
                Number.parseInt(endStr, 10),
                RANGE_PAYLOAD.byteLength - 1,
              )
            : RANGE_PAYLOAD.byteLength - 1;
        const slice = RANGE_PAYLOAD.subarray(start, end + 1);
        res.writeHead(206, {
          "content-type": "application/octet-stream",
          "accept-ranges": "bytes",
          "content-range": `bytes ${start}-${end}/${RANGE_PAYLOAD.byteLength}`,
          "content-length": String(slice.byteLength),
        });
        res.end(slice);
        return;
      }
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "accept-ranges": "bytes",
        "content-length": String(RANGE_PAYLOAD.byteLength),
      });
      res.end(RANGE_PAYLOAD);
      return;
    }

    res.writeHead(404);
    res.end("not found");
  });

  const wss = new WebSocketServer({ server: httpServer, path: "/ws" });
  wss.on("connection", (ws) => {
    ws.send(JSON.stringify({ kind: "welcome" }));
    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        ws.send(data, { binary: true });
      } else {
        ws.send(`echo:${data.toString("utf8")}`);
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", () => {
      httpServer.off("error", reject);
      resolve();
    });
  });

  const port = (httpServer.address() as AddressInfo).port;
  return {
    port,
    async close(): Promise<void> {
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      });
    },
  };
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "bb-holepunch-p2p-e2e-"));
}

describe("Holepunch P2P 4-pillar local-DHT E2E", () => {
  let dhtNetwork: LocalDhtNetwork;
  let targetServer: TargetHttpWsServer;
  const activeServers: HolepunchP2PServer[] = [];
  const activeClients: HolepunchP2PClient[] = [];
  const tempDirs: string[] = [];

  beforeAll(async () => {
    dhtNetwork = await LocalDhtNetwork.create();
    targetServer = await startTargetHttpWsServer();
  });

  afterEach(async () => {
    while (activeClients.length > 0) {
      await activeClients
        .pop()!
        .close()
        .catch(() => {});
    }
    while (activeServers.length > 0) {
      await activeServers
        .pop()!
        .stop()
        .catch(() => {});
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  afterAll(async () => {
    await targetServer?.close();
    await dhtNetwork?.destroy();
  });

  it("Pillar 1: enforces firewall denial, pairs via bb-p2p:// URI, pins key, and rejects reused/invalid/expired tokens", async () => {
    const dataDir = makeTempDir();
    tempDirs.push(dataDir);
    let clock = 1_700_000_000_000;
    const rejectedPeers = new AsyncQueue<string>();

    const server = new HolepunchP2PServer({
      dataDir,
      targetPort: targetServer.port,
      bootstrap: [dhtNetwork.bootstrapAddr],
      now: () => clock,
      onFirewallRejected: (hex) => rejectedPeers.push(hex),
    });
    activeServers.push(server);
    await server.start();

    const strangerKey = deriveEd25519KeypairFromSeed(
      Uint8Array.from(randomBytes(32)),
    );
    const blockedClient = new HolepunchP2PClient({
      serverPublicKey: server.publicKeyB64Url,
      keypair: strangerKey,
      bootstrap: [dhtNetwork.bootstrapAddr],
      connectTimeoutMs: 5_000,
    });
    activeClients.push(blockedClient);

    await expect(blockedClient.connect()).rejects.toThrow();
    const rejectedHex = await rejectedPeers.next(5_000, "firewall rejection");
    expect(rejectedHex).toBe(strangerKey.publicKeyHex);

    const offer = server.createPairingOffer({
      deviceName: "Pixel E2E",
      ttlMs: 60_000,
      accessCode: "TEST-CODE-1",
    });
    const parsedOffer = decodePairingUri(offer.uri);
    expect(parsedOffer.serverPublicKeyHex).toBe(server.publicKeyHex);
    expect(parsedOffer.accessCode).toBe("TEST-CODE-1");

    const clientKey = deriveEd25519KeypairFromSeed(
      Uint8Array.from(randomBytes(32)),
    );
    const pairedClient = new HolepunchP2PClient({
      serverPublicKey: parsedOffer.serverPublicKeyB64Url,
      keypair: clientKey,
      pairingSecret: parsedOffer.pairingSecret,
      deviceName: "Pixel E2E",
      bootstrap: [dhtNetwork.bootstrapAddr],
    });
    activeClients.push(pairedClient);

    const connected = await pairedClient.connect();
    expect(connected.deviceId).toMatch(/^p2p_/u);
    expect(server.listDevices()).toHaveLength(1);
    expect(server.listDevices()[0]?.peerPublicKeyHex).toBe(
      clientKey.publicKeyHex,
    );

    const reuseOffer = server.createPairingOffer({ ttlMs: 60_000 });
    expect(reuseOffer.token.secret).not.toBe(offer.token.secret);

    const reuseAttempt = new HolepunchP2PClient({
      serverPublicKey: server.publicKeyB64Url,
      keypair: deriveEd25519KeypairFromSeed(Uint8Array.from(randomBytes(32))),
      pairingSecret: parsedOffer.pairingSecret,
      bootstrap: [dhtNetwork.bootstrapAddr],
    });
    activeClients.push(reuseAttempt);
    await expect(reuseAttempt.connect()).rejects.toMatchObject({
      name: HolepunchP2PAuthError.name,
      code: "invalid_token",
    });

    const badSecretAttempt = new HolepunchP2PClient({
      serverPublicKey: server.publicKeyB64Url,
      keypair: deriveEd25519KeypairFromSeed(Uint8Array.from(randomBytes(32))),
      pairingSecret: "definitely-not-a-valid-secret-1234",
      bootstrap: [dhtNetwork.bootstrapAddr],
    });
    activeClients.push(badSecretAttempt);
    await expect(badSecretAttempt.connect()).rejects.toMatchObject({
      name: HolepunchP2PAuthError.name,
      code: "invalid_token",
    });

    const shortLived = server.createPairingOffer({ ttlMs: 1_000 });
    const keepWindowOpen = server.createPairingOffer({ ttlMs: 60_000 });
    expect(keepWindowOpen.token.secret.length).toBeGreaterThan(16);
    clock += 2_000;

    const expiredAttempt = new HolepunchP2PClient({
      serverPublicKey: server.publicKeyB64Url,
      keypair: deriveEd25519KeypairFromSeed(Uint8Array.from(randomBytes(32))),
      pairingSecret: shortLived.token.secret,
      bootstrap: [dhtNetwork.bootstrapAddr],
    });
    activeClients.push(expiredAttempt);
    await expect(expiredAttempt.connect()).rejects.toMatchObject({
      name: HolepunchP2PAuthError.name,
      code: "token_expired",
    });
  });

  it("Pillar 2: proxies HTTP GET/POST, Host & Range headers, concurrent requests, and bidirectional WebSocket frames", async () => {
    const dataDir = makeTempDir();
    tempDirs.push(dataDir);

    const server = new HolepunchP2PServer({
      dataDir,
      targetPort: targetServer.port,
      bootstrap: [dhtNetwork.bootstrapAddr],
    });
    activeServers.push(server);
    await server.start();

    const offer = server.createPairingOffer({ deviceName: "Traffic Client" });
    const client = new HolepunchP2PClient({
      serverPublicKey: server.publicKeyB64Url,
      keypair: deriveEd25519KeypairFromSeed(Uint8Array.from(randomBytes(32))),
      pairingSecret: offer.token.secret,
      bootstrap: [dhtNetwork.bootstrapAddr],
    });
    activeClients.push(client);
    const { localBaseUrl, localPort } = await client.connect();

    const getRes = await fetch(`${localBaseUrl}/api/v1/echo-headers?seq=1`, {
      headers: { "x-test-header": "holepunch-ok" },
    });
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as {
      host: string;
      custom: string;
      seq: string;
    };
    expect(getBody.host).toBe(`127.0.0.1:${localPort}`);
    expect(getBody.custom).toBe("holepunch-ok");
    expect(getBody.seq).toBe("1");

    const postPayload = JSON.stringify({
      message: "hello over protomux",
      count: 42,
    });
    const postRes = await fetch(`${localBaseUrl}/api/v1/echo-body`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: postPayload,
    });
    expect(postRes.status).toBe(200);
    const postBody = (await postRes.json()) as { host: string; body: string };
    expect(postBody.host).toBe(`127.0.0.1:${localPort}`);
    expect(postBody.body).toBe(postPayload);

    const rangeStart = 1_024;
    const rangeEnd = 140_000;
    const rangeRes = await fetch(`${localBaseUrl}/api/v1/range-file`, {
      headers: { range: `bytes=${rangeStart}-${rangeEnd}` },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("content-range")).toBe(
      `bytes ${rangeStart}-${rangeEnd}/${RANGE_PAYLOAD_BYTES}`,
    );
    const rangeBytes = new Uint8Array(await rangeRes.arrayBuffer());
    expect(rangeBytes.byteLength).toBe(rangeEnd - rangeStart + 1);
    expect(sha256Hex(rangeBytes)).toBe(
      sha256Hex(RANGE_PAYLOAD.subarray(rangeStart, rangeEnd + 1)),
    );

    const concurrentResponses = await Promise.all(
      Array.from({ length: 12 }, async (_, index) => {
        const res = await fetch(
          `${localBaseUrl}/api/v1/echo-headers?seq=${index}`,
        );
        expect(res.status).toBe(200);
        return (await res.json()) as { seq: string };
      }),
    );
    expect(concurrentResponses.map((item) => item.seq)).toEqual(
      Array.from({ length: 12 }, (_, index) => String(index)),
    );

    const ws = new WebSocket(`ws://127.0.0.1:${localPort}/ws`);
    const wsMessages = new AsyncQueue<{ isBinary: boolean; data: Buffer }>();
    const wsOpened = new AsyncSignal<void>();

    ws.on("open", () => wsOpened.resolve());
    ws.on("error", (err) => wsOpened.reject(err));
    ws.on("message", (data, isBinary) => {
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data);
      wsMessages.push({ isBinary, data: buf });
    });

    await wsOpened.wait(10_000, "websocket open");
    const welcome = await wsMessages.next(10_000, "welcome frame");
    expect(welcome.isBinary).toBe(false);
    expect(JSON.parse(welcome.data.toString("utf8"))).toEqual({
      kind: "welcome",
    });

    ws.send("ping-over-p2p");
    const echoedText = await wsMessages.next(10_000, "text echo");
    expect(echoedText.isBinary).toBe(false);
    expect(echoedText.data.toString("utf8")).toBe("echo:ping-over-p2p");

    const binaryFrame = randomBytes(72_000);
    ws.send(binaryFrame);
    const echoedBinary = await wsMessages.next(10_000, "binary echo");
    expect(echoedBinary.isBinary).toBe(true);
    expect(sha256Hex(echoedBinary.data)).toBe(sha256Hex(binaryFrame));

    const wsClosed = new AsyncSignal<void>();
    ws.on("close", () => wsClosed.resolve());
    ws.close();
    await wsClosed.wait(5_000, "websocket close");
  });

  it("Pillar 3: survives abrupt peer drop, reloads persisted keypair/peers across host restart, and handles suspend/resume", async () => {
    const dataDir = makeTempDir();
    tempDirs.push(dataDir);
    const sessionClosed = new AsyncSignal<void>();

    const server1 = new HolepunchP2PServer({
      dataDir,
      targetPort: targetServer.port,
      bootstrap: [dhtNetwork.bootstrapAddr],
      onSessionClosed: () => sessionClosed.resolve(),
    });
    activeServers.push(server1);
    await server1.start();

    const serverPubKey = server1.publicKeyB64Url;
    const clientKey = deriveEd25519KeypairFromSeed(
      Uint8Array.from(randomBytes(32)),
    );

    const dropOffer = server1.createPairingOffer();
    const dropPeerKey = deriveEd25519KeypairFromSeed(
      Uint8Array.from(randomBytes(32)),
    );
    const rawConn = await dhtNetwork.connectRaw(server1.publicKey, dropPeerKey);
    const rawOpen = new AsyncSignal<void>();
    rawConn.once("open", () => rawOpen.resolve());
    await rawOpen.wait(10_000, "raw peer open");
    rawConn.destroy(new Error("ECONNRESET"));
    await sessionClosed.wait(10_000, "server session cleanup after ECONNRESET");
    expect(server1.isListening).toBe(true);

    const client1 = new HolepunchP2PClient({
      serverPublicKey: serverPubKey,
      keypair: clientKey,
      pairingSecret: dropOffer.token.secret,
      deviceName: "Persistent Phone",
      bootstrap: [dhtNetwork.bootstrapAddr],
    });
    activeClients.push(client1);
    await client1.connect();
    await client1.close();

    await server1.suspend();
    expect(server1.isSuspended).toBe(true);
    await server1.resume();
    expect(server1.isSuspended).toBe(false);

    await server1.stop();

    const server2 = new HolepunchP2PServer({
      dataDir,
      targetPort: targetServer.port,
      bootstrap: [dhtNetwork.bootstrapAddr],
    });
    activeServers.push(server2);
    await server2.start();

    expect(server2.publicKeyB64Url).toBe(serverPubKey);
    expect(server2.listDevices()).toHaveLength(1);

    const reconnectedClient = new HolepunchP2PClient({
      serverPublicKey: serverPubKey,
      keypair: clientKey,
      bootstrap: [dhtNetwork.bootstrapAddr],
    });
    activeClients.push(reconnectedClient);
    const { localBaseUrl } = await reconnectedClient.connect();

    const res = await fetch(
      `${localBaseUrl}/api/v1/echo-headers?seq=restarted`,
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { seq: string }).seq).toBe("restarted");
  });

  it("Pillar 4: revocation drops active connections immediately & blocks reconnect, and maxConnections + preAuthTimeout reclaim slots", async () => {
    const dataDir = makeTempDir();
    tempDirs.push(dataDir);
    const sessionClosedQueue = new AsyncQueue<number>();
    const firewallRejectedQueue = new AsyncQueue<string>();

    const server = new HolepunchP2PServer({
      dataDir,
      targetPort: targetServer.port,
      bootstrap: [dhtNetwork.bootstrapAddr],
      maxConnections: 1,
      preAuthTimeoutMs: 300,
      onSessionClosed: () =>
        sessionClosedQueue.push(server.activeConnectionCount),
      onFirewallRejected: (hex) => firewallRejectedQueue.push(hex),
    });
    activeServers.push(server);
    await server.start();

    const offerA = server.createPairingOffer({ deviceName: "Revocable Phone" });
    const idleKey = deriveEd25519KeypairFromSeed(
      Uint8Array.from(randomBytes(32)),
    );
    const idleRawConn = await dhtNetwork.connectRaw(server.publicKey, idleKey);
    const idleOpened = new AsyncSignal<void>();
    idleRawConn.once("open", () => idleOpened.resolve());
    await idleOpened.wait(10_000, "idle raw peer open");

    const remainingAfterPreAuthEviction = await sessionClosedQueue.nextMatching(
      (count) => count === 0,
      5_000,
      "pre-auth slot reclamation",
    );
    expect(remainingAfterPreAuthEviction).toBe(0);
    idleRawConn.destroy();

    const peerKeyB = deriveEd25519KeypairFromSeed(
      Uint8Array.from(randomBytes(32)),
    );
    const offerB = server.createPairingOffer({ deviceName: "Control Phone" });
    const redeemedB = server.registry.redeemPairingToken(
      offerB.token.secret,
      peerKeyB.publicKey,
    );
    expect(redeemedB.ok).toBe(true);

    const pairedKeyA = deriveEd25519KeypairFromSeed(
      Uint8Array.from(randomBytes(32)),
    );
    const clientClosed = new AsyncSignal<void>();
    const pairedClientA = new HolepunchP2PClient({
      serverPublicKey: server.publicKeyB64Url,
      keypair: pairedKeyA,
      pairingSecret: offerA.token.secret,
      deviceName: "Revocable Phone",
      bootstrap: [dhtNetwork.bootstrapAddr],
      onClose: () => clientClosed.resolve(),
    });
    activeClients.push(pairedClientA);
    const { deviceId, localPort } = await pairedClientA.connect();
    expect(server.activeConnectionCount).toBe(1);
    expect(server.registry.hasActivePairingWindow()).toBe(false);

    const overflowClientB = new HolepunchP2PClient({
      serverPublicKey: server.publicKeyB64Url,
      keypair: peerKeyB,
      bootstrap: [dhtNetwork.bootstrapAddr],
      connectTimeoutMs: 2_500,
    });
    activeClients.push(overflowClientB);
    await expect(overflowClientB.connect()).rejects.toThrow();
    expect(server.activeConnectionCount).toBe(1);

    const ws = new WebSocket(`ws://127.0.0.1:${localPort}/ws`);
    const wsOpen = new AsyncSignal<void>();
    const wsClose = new AsyncSignal<void>();
    ws.on("open", () => wsOpen.resolve());
    ws.on("close", () => wsClose.resolve());
    ws.on("error", () => {});
    await wsOpen.wait(10_000, "ws open before revoke");

    const revoked = server.revokeDevice(deviceId);
    expect(revoked?.revokedAt).not.toBeNull();

    await Promise.all([
      clientClosed.wait(5_000, "revoked client closed"),
      wsClose.wait(5_000, "revoked websocket closed"),
    ]);
    expect(server.activeConnectionCount).toBe(0);

    const reconnectAfterRevoke = new HolepunchP2PClient({
      serverPublicKey: server.publicKeyB64Url,
      keypair: pairedKeyA,
      bootstrap: [dhtNetwork.bootstrapAddr],
      connectTimeoutMs: 3_000,
    });
    activeClients.push(reconnectAfterRevoke);
    await expect(reconnectAfterRevoke.connect()).rejects.toThrow();
    const blockedHex = await firewallRejectedQueue.next(
      5_000,
      "firewall rejection of revoked peer",
    );
    expect(blockedHex).toBe(pairedKeyA.publicKeyHex);

    const controlClientB = new HolepunchP2PClient({
      serverPublicKey: server.publicKeyB64Url,
      keypair: peerKeyB,
      bootstrap: [dhtNetwork.bootstrapAddr],
    });
    activeClients.push(controlClientB);
    const controlConnected = await controlClientB.connect();
    const controlRes = await fetch(
      `${controlConnected.localBaseUrl}/api/v1/echo-headers?seq=control`,
    );
    expect(controlRes.status).toBe(200);
    expect(((await controlRes.json()) as { seq: string }).seq).toBe("control");
  });
});

import { createHash, randomBytes } from "node:crypto";
import http, { type Server as HttpServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import net, { type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import {
  createIsolatedProtomux,
  CTRL_PROTOCOL,
  decodePairingUri,
  deriveEd25519KeypairFromSeed,
  HolepunchP2PAuthError,
  HolepunchP2PClient,
  HolepunchP2PServer,
  MAX_CTRL_JSON_BYTES,
  MAX_TCP_FRAME_BYTES,
  PROTOCOL_VERSION,
  safeUintCodec,
  TCP_MUX_PROTOCOL,
  type CtrlAuthResponse,
} from "../src/index.js";
import {
  createBoundedStringCodec,
  createTcpDataFrameCodec,
  createTcpResetFrameCodec,
} from "../src/protocol.js";
import { LocalDhtNetwork } from "./harness/local-dht-network.js";
import { AsyncQueue, AsyncSignal } from "./harness/readiness-barriers.js";

const RANGE_PAYLOAD_BYTES = 180_000;
const RANGE_PAYLOAD = randomBytes(RANGE_PAYLOAD_BYTES);

interface TargetHttpWsServer {
  port: number;
  connectionCount: number;
  close(): Promise<void>;
}

async function startTargetHttpWsServer(): Promise<TargetHttpWsServer> {
  let connectionCount = 0;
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
  httpServer.on("connection", () => {
    connectionCount += 1;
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
    get connectionCount(): number {
      return connectionCount;
    },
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
  const activeNetServers: net.Server[] = [];
  const activeNetSockets = new Set<Socket>();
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
    for (const sock of Array.from(activeNetSockets)) {
      sock.destroy();
    }
    activeNetSockets.clear();
    while (activeNetServers.length > 0) {
      const srv = activeNetServers.pop()!;
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
      });
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  afterAll(async () => {
    await targetServer?.close();
    await dhtNetwork?.destroy();
  });

  it("Pillar 1: enforces firewall denial, pairs via bb-p2p:// URI, pins key, enforces single-use concurrency, and rejects reused/invalid/expired tokens", async () => {
    const dataDir = makeTempDir();
    tempDirs.push(dataDir);
    let clock = 1_700_000_000_000;
    const rejectedPeers = new AsyncQueue<string>();

    const server = new HolepunchP2PServer({
      dataDir,
      targetPort: targetServer.port,
      dhtHost: dhtNetwork.dhtHost,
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
      dhtHost: dhtNetwork.dhtHost,
      bootstrap: [dhtNetwork.bootstrapAddr],
      connectTimeoutMs: 5_000,
    });
    activeClients.push(blockedClient);

    const blockedErr = await blockedClient.connect().then(
      () => null,
      (err: unknown) => err,
    );
    expect(blockedErr).toBeInstanceOf(Error);
    expect((blockedErr as Error).message).not.toMatch(/Timed out/u);
    const rejectedHex = await rejectedPeers.next(5_000, "firewall rejection");
    expect(rejectedHex).toBe(strangerKey.publicKeyHex);
    expect(server.activeConnectionCount).toBe(0);

    const offer = server.createPairingOffer({
      deviceName: "Pixel E2E",
      ttlMs: 60_000,
      accessCode: "TEST-CODE-1",
    });
    const parsedOffer = decodePairingUri(offer.uri);
    expect(parsedOffer.serverPublicKeyHex).toBe(server.publicKeyHex);
    expect(parsedOffer.accessCode).toBe("TEST-CODE-1");

    const clientKeyA = deriveEd25519KeypairFromSeed(
      Uint8Array.from(randomBytes(32)),
    );
    const clientKeyB = deriveEd25519KeypairFromSeed(
      Uint8Array.from(randomBytes(32)),
    );
    const racerA = new HolepunchP2PClient({
      serverPublicKey: parsedOffer.serverPublicKeyB64Url,
      keypair: clientKeyA,
      pairingSecret: parsedOffer.pairingSecret,
      deviceName: "Pixel E2E A",
      dhtHost: dhtNetwork.dhtHost,
      bootstrap: [dhtNetwork.bootstrapAddr],
    });
    const racerB = new HolepunchP2PClient({
      serverPublicKey: parsedOffer.serverPublicKeyB64Url,
      keypair: clientKeyB,
      pairingSecret: parsedOffer.pairingSecret,
      deviceName: "Pixel E2E B",
      dhtHost: dhtNetwork.dhtHost,
      bootstrap: [dhtNetwork.bootstrapAddr],
    });
    activeClients.push(racerA, racerB);

    const raceResults = await Promise.allSettled([
      racerA.connect(),
      racerB.connect(),
    ]);
    const fulfilled = raceResults.filter((r) => r.status === "fulfilled");
    const rejected = raceResults.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(server.listDevices()).toHaveLength(1);
    const winnerHex = server.listDevices()[0]!.peerPublicKeyHex;
    expect(
      [clientKeyA.publicKeyHex, clientKeyB.publicKeyHex].includes(winnerHex),
    ).toBe(true);
    const loserHex =
      winnerHex === clientKeyA.publicKeyHex
        ? clientKeyB.publicKeyHex
        : clientKeyA.publicKeyHex;
    const loserReason = rejected[0]!.reason;
    if (loserReason instanceof HolepunchP2PAuthError) {
      expect(loserReason.code).toBe("invalid_token");
    } else {
      expect(loserReason).toBeInstanceOf(Error);
      expect((loserReason as Error).message).not.toMatch(/Timed out/u);
      expect(
        await rejectedPeers.next(5_000, "losing racer firewall rejection"),
      ).toBe(loserHex);
    }

    const reuseOffer = server.createPairingOffer({ ttlMs: 60_000 });
    expect(reuseOffer.token.secret).not.toBe(offer.token.secret);

    const reuseAttempt = new HolepunchP2PClient({
      serverPublicKey: server.publicKeyB64Url,
      keypair: deriveEd25519KeypairFromSeed(Uint8Array.from(randomBytes(32))),
      pairingSecret: parsedOffer.pairingSecret,
      dhtHost: dhtNetwork.dhtHost,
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
      dhtHost: dhtNetwork.dhtHost,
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
      dhtHost: dhtNetwork.dhtHost,
      bootstrap: [dhtNetwork.bootstrapAddr],
    });
    activeClients.push(expiredAttempt);
    await expect(expiredAttempt.connect()).rejects.toMatchObject({
      name: HolepunchP2PAuthError.name,
      code: "token_expired",
    });
  });

  it("Pillar 2: proxies HTTP GET/POST, Host & Range headers, concurrent requests, bidirectional WebSockets, and clean half-close flush", async () => {
    const dataDir = makeTempDir();
    tempDirs.push(dataDir);

    const server = new HolepunchP2PServer({
      dataDir,
      targetPort: targetServer.port,
      dhtHost: dhtNetwork.dhtHost,
      bootstrap: [dhtNetwork.bootstrapAddr],
    });
    activeServers.push(server);
    await server.start();

    const offer = server.createPairingOffer({ deviceName: "Traffic Client" });
    const client = new HolepunchP2PClient({
      serverPublicKey: server.publicKeyB64Url,
      keypair: deriveEd25519KeypairFromSeed(Uint8Array.from(randomBytes(32))),
      pairingSecret: offer.token.secret,
      dhtHost: dhtNetwork.dhtHost,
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

    const halfClosePayload = randomBytes(128 * 1024);
    const halfCloseTarget = net.createServer(
      { allowHalfOpen: true },
      (sock) => {
        activeNetSockets.add(sock);
        sock.once("close", () => activeNetSockets.delete(sock));
        sock.on("error", () => {});
        sock.resume();
        sock.on("end", () => {
          sock.end(halfClosePayload);
        });
      },
    );
    activeNetServers.push(halfCloseTarget);
    await new Promise<void>((resolve) =>
      halfCloseTarget.listen(0, "127.0.0.1", () => resolve()),
    );
    const halfClosePort = (halfCloseTarget.address() as AddressInfo).port;

    const halfDir = makeTempDir();
    tempDirs.push(halfDir);
    const halfServer = new HolepunchP2PServer({
      dataDir: halfDir,
      targetPort: halfClosePort,
      dhtHost: dhtNetwork.dhtHost,
      bootstrap: [dhtNetwork.bootstrapAddr],
    });
    activeServers.push(halfServer);
    await halfServer.start();
    const halfOffer = halfServer.createPairingOffer();
    const halfClient = new HolepunchP2PClient({
      serverPublicKey: halfServer.publicKeyB64Url,
      keypair: deriveEd25519KeypairFromSeed(Uint8Array.from(randomBytes(32))),
      pairingSecret: halfOffer.token.secret,
      dhtHost: dhtNetwork.dhtHost,
      bootstrap: [dhtNetwork.bootstrapAddr],
    });
    activeClients.push(halfClient);
    const halfConn = await halfClient.connect();

    const receivedChunks: Buffer[] = [];
    const halfDone = new AsyncSignal<void>();
    const localSock = net.connect({
      host: "127.0.0.1",
      port: halfConn.localPort,
      allowHalfOpen: true,
    });
    localSock.on("data", (chunk: Buffer) => receivedChunks.push(chunk));
    localSock.on("end", () => halfDone.resolve());
    localSock.on("error", (err) => halfDone.reject(err));
    localSock.once("connect", () => {
      localSock.end(Buffer.from("request-done"));
    });
    await halfDone.wait(10_000, "half-close response flush");
    const fullReceived = Buffer.concat(receivedChunks);
    expect(fullReceived.byteLength).toBe(halfClosePayload.byteLength);
    expect(sha256Hex(fullReceived)).toBe(sha256Hex(halfClosePayload));
    localSock.destroy();

    const satTarget = net.createServer({ allowHalfOpen: true }, (sock) => {
      activeNetSockets.add(sock);
      sock.once("close", () => activeNetSockets.delete(sock));
      sock.on("error", () => {});
      const received: Buffer[] = [];
      sock.on("data", (chunk: Buffer) => {
        received.push(chunk);
        sock.pause();
        setImmediate(() => {
          if (!sock.destroyed) {
            sock.resume();
          }
        });
      });
      sock.on("end", () => {
        sock.end(Buffer.from(sha256Hex(Buffer.concat(received)), "utf8"));
      });
    });
    activeNetServers.push(satTarget);
    await new Promise<void>((resolve) =>
      satTarget.listen(0, "127.0.0.1", () => resolve()),
    );
    const satTargetPort = (satTarget.address() as AddressInfo).port;

    const satDir = makeTempDir();
    tempDirs.push(satDir);
    const satServer = new HolepunchP2PServer({
      dataDir: satDir,
      targetPort: satTargetPort,
      dhtHost: dhtNetwork.dhtHost,
      bootstrap: [dhtNetwork.bootstrapAddr],
      maxStreamWritableBytes: 64 * 1024,
      maxTotalWritableBytes: 24 * 1024,
    });
    activeServers.push(satServer);
    await satServer.start();
    const satOffer = satServer.createPairingOffer();
    const satClient = new HolepunchP2PClient({
      serverPublicKey: satServer.publicKeyB64Url,
      keypair: deriveEd25519KeypairFromSeed(Uint8Array.from(randomBytes(32))),
      pairingSecret: satOffer.token.secret,
      dhtHost: dhtNetwork.dhtHost,
      bootstrap: [dhtNetwork.bootstrapAddr],
      maxStreamWritableBytes: 64 * 1024,
      maxTotalWritableBytes: 24 * 1024,
    });
    activeClients.push(satClient);
    const satConn = await satClient.connect();

    const satPayloads = Array.from({ length: 4 }, () => randomBytes(96 * 1024));
    const satDigests = await Promise.all(
      satPayloads.map(
        (payload) =>
          new Promise<string>((resolve, reject) => {
            const sock = net.connect({
              host: "127.0.0.1",
              port: satConn.localPort,
              allowHalfOpen: true,
            });
            const digestChunks: Buffer[] = [];
            sock.on("data", (chunk: Buffer) => digestChunks.push(chunk));
            sock.on("end", () => {
              const digest = Buffer.concat(digestChunks).toString("utf8");
              sock.destroy();
              resolve(digest);
            });
            sock.on("error", (err) => {
              sock.destroy();
              reject(err);
            });
            sock.once("connect", () => {
              for (let off = 0; off < payload.byteLength; off += 8 * 1024) {
                sock.write(
                  payload.subarray(
                    off,
                    Math.min(off + 8 * 1024, payload.byteLength),
                  ),
                );
              }
              sock.end();
            });
          }),
      ),
    );
    expect(satDigests).toEqual(satPayloads.map((p) => sha256Hex(p)));
  });

  it("Pillar 3: survives abrupt peer drop (including mid-stream reset), reloads persisted keypair/peers across host restart, and handles suspend/resume", async () => {
    const dataDir = makeTempDir();
    tempDirs.push(dataDir);
    const sessionClosedQueue = new AsyncQueue<number>();

    const liveSocketOpened = new AsyncSignal<Socket>();
    const liveSocketClosed = new AsyncSignal<void>();
    const liveTarget = net.createServer({ allowHalfOpen: true }, (sock) => {
      activeNetSockets.add(sock);
      liveSocketOpened.resolve(sock);
      sock.once("close", () => {
        activeNetSockets.delete(sock);
        liveSocketClosed.resolve();
      });
      sock.on("error", () => {});
      sock.resume();
    });
    activeNetServers.push(liveTarget);
    await new Promise<void>((resolve) =>
      liveTarget.listen(0, "127.0.0.1", () => resolve()),
    );
    const liveTargetPort = (liveTarget.address() as AddressInfo).port;

    const server1 = new HolepunchP2PServer({
      dataDir,
      targetPort: liveTargetPort,
      dhtHost: dhtNetwork.dhtHost,
      bootstrap: [dhtNetwork.bootstrapAddr],
      onSessionClosed: () =>
        sessionClosedQueue.push(server1.activeConnectionCount),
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
    await sessionClosedQueue.nextMatching(
      (count) => count === 0,
      10_000,
      "server session cleanup after pre-auth ECONNRESET",
    );
    expect(server1.isListening).toBe(true);

    const client1 = new HolepunchP2PClient({
      serverPublicKey: serverPubKey,
      keypair: clientKey,
      pairingSecret: dropOffer.token.secret,
      deviceName: "Persistent Phone",
      dhtHost: dhtNetwork.dhtHost,
      bootstrap: [dhtNetwork.bootstrapAddr],
    });
    activeClients.push(client1);
    const conn1 = await client1.connect();

    const activeLocalSock = net.connect(conn1.localPort, "127.0.0.1");
    activeLocalSock.on("error", () => {});
    activeLocalSock.write("live-stream-bytes");
    await liveSocketOpened.wait(10_000, "live target socket open");

    await client1.close();
    await Promise.all([
      liveSocketClosed.wait(10_000, "target socket closed on peer drop"),
      sessionClosedQueue.nextMatching(
        (count) => count === 0,
        10_000,
        "server cleaned up after active stream reset",
      ),
    ]);
    activeLocalSock.destroy();

    await server1.suspend();
    expect(server1.isSuspended).toBe(true);
    await server1.resume();
    expect(server1.isSuspended).toBe(false);

    await server1.stop();

    const server2 = new HolepunchP2PServer({
      dataDir,
      targetPort: targetServer.port,
      dhtHost: dhtNetwork.dhtHost,
      bootstrap: [dhtNetwork.bootstrapAddr],
    });
    activeServers.push(server2);
    await server2.start();

    expect(server2.publicKeyB64Url).toBe(serverPubKey);
    expect(server2.listDevices()).toHaveLength(1);

    const reconnectedClient = new HolepunchP2PClient({
      serverPublicKey: serverPubKey,
      keypair: clientKey,
      dhtHost: dhtNetwork.dhtHost,
      bootstrap: [dhtNetwork.bootstrapAddr],
    });
    activeClients.push(reconnectedClient);
    const { localBaseUrl } = await reconnectedClient.connect();

    const res = await fetch(
      `${localBaseUrl}/api/v1/echo-headers?seq=restarted`,
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { seq: string }).seq).toBe("restarted");

    await expect(reconnectedClient.connect()).rejects.toThrow(
      /already connected/u,
    );
    const resAfterRepeat = await fetch(
      `${localBaseUrl}/api/v1/echo-headers?seq=after-repeat`,
    );
    expect(resAfterRepeat.status).toBe(200);
    expect(((await resAfterRepeat.json()) as { seq: string }).seq).toBe(
      "after-repeat",
    );

    const cancelServerDir = makeTempDir();
    tempDirs.push(cancelServerDir);
    const cancelServer = new HolepunchP2PServer({
      dataDir: cancelServerDir,
      targetPort: targetServer.port,
      dhtHost: dhtNetwork.dhtHost,
      bootstrap: [dhtNetwork.bootstrapAddr],
    });
    activeServers.push(cancelServer);
    const inflightStart = cancelServer.start();
    await cancelServer.stop();
    await expect(inflightStart).rejects.toThrow(/stopped/iu);
    expect(cancelServer.isListening).toBe(false);

    let cancelClientCloseCount = 0;
    const cancelClient = new HolepunchP2PClient({
      serverPublicKey: serverPubKey,
      keypair: clientKey,
      dhtHost: dhtNetwork.dhtHost,
      bootstrap: [dhtNetwork.bootstrapAddr],
      connectTimeoutMs: 15_000,
      onClose: () => {
        cancelClientCloseCount += 1;
      },
    });
    activeClients.push(cancelClient);
    const inflightConnect = cancelClient.connect();
    const closePromiseA = cancelClient.close();
    const closePromiseB = cancelClient.close();
    expect(closePromiseA).toBe(closePromiseB);
    await closePromiseA;
    await expect(inflightConnect).rejects.toThrow(/closed/iu);
    expect(cancelClientCloseCount).toBe(1);

    const bindCancelClient = new HolepunchP2PClient({
      serverPublicKey: serverPubKey,
      keypair: clientKey,
      dhtHost: dhtNetwork.dhtHost,
      bootstrap: [dhtNetwork.bootstrapAddr],
      connectTimeoutMs: 15_000,
    });
    activeClients.push(bindCancelClient);
    const origCreateServer = net.createServer;
    let releaseDeferredListen: (() => void) | null = null;
    const listenEntered = new AsyncSignal<void>();
    (net as { createServer: typeof net.createServer }).createServer = ((
      ...args: unknown[]
    ) => {
      const srv = (origCreateServer as (...a: unknown[]) => net.Server)(
        ...args,
      );
      const origListen = srv.listen.bind(srv);
      srv.listen = ((...listenArgs: unknown[]) => {
        listenEntered.resolve();
        releaseDeferredListen = () => {
          (origListen as (...a: unknown[]) => net.Server)(...listenArgs);
        };
        return srv;
      }) as typeof srv.listen;
      return srv;
    }) as typeof net.createServer;
    try {
      const bindConnectPromise = bindCancelClient.connect();
      await listenEntered.wait(10_000, "local proxy server.listen entered");
      await bindCancelClient.close();
      await expect(bindConnectPromise).rejects.toThrow(
        /closed while local proxy was binding/u,
      );
      if (releaseDeferredListen !== null) {
        (releaseDeferredListen as () => void)();
      }
    } finally {
      (net as { createServer: typeof net.createServer }).createServer =
        origCreateServer;
    }
  });

  it("Pillar 4: enforces revocation even during open pairing windows, maxConnections + pre-auth timeout, malformed wire isolation, pre-auth tcp rejection, late-auth latch, duplicate streamId teardown, and backpressure cap", async () => {
    const isolationDir = makeTempDir();
    tempDirs.push(isolationDir);
    const isolationClosedQueue = new AsyncQueue<number>();
    const isolationServer = new HolepunchP2PServer({
      dataDir: isolationDir,
      targetPort: targetServer.port,
      dhtHost: dhtNetwork.dhtHost,
      bootstrap: [dhtNetwork.bootstrapAddr],
      preAuthTimeoutMs: 30_000,
      onSessionClosed: () =>
        isolationClosedQueue.push(isolationServer.activeConnectionCount),
    });
    activeServers.push(isolationServer);
    await isolationServer.start();

    const isolationOffer = isolationServer.createPairingOffer({
      deviceName: "Isolation Witness",
    });
    const badWireKey = deriveEd25519KeypairFromSeed(
      Uint8Array.from(randomBytes(32)),
    );
    const badWireConn = await dhtNetwork.connectRaw(
      isolationServer.publicKey,
      badWireKey,
    );
    const badWireOpen = new AsyncSignal<void>();
    badWireConn.once("open", () => badWireOpen.resolve());
    await badWireOpen.wait(10_000, "malformed wire peer open");
    badWireConn.write(Buffer.from([0xff]));
    await isolationClosedQueue.nextMatching(
      (count) => count === 0,
      3_000,
      "malformed wire session isolated before pre-auth timeout",
    );
    badWireConn.destroy();
    expect(isolationServer.isListening).toBe(true);

    const targetConnectionsBefore = targetServer.connectionCount;
    const preAuthTcpKey = deriveEd25519KeypairFromSeed(
      Uint8Array.from(randomBytes(32)),
    );
    const preAuthTcpConn = await dhtNetwork.connectRaw(
      isolationServer.publicKey,
      preAuthTcpKey,
    );
    const preAuthMux = createIsolatedProtomux(preAuthTcpConn);
    const preAuthAuthResponses: CtrlAuthResponse[] = [];
    const authCodec = createBoundedStringCodec(MAX_CTRL_JSON_BYTES);
    const preAuthCtrl = preAuthMux.createChannel({
      protocol: CTRL_PROTOCOL,
      unique: true,
      handshake: safeUintCodec,
    });
    preAuthCtrl!.addMessage({ encoding: authCodec });
    preAuthCtrl!.addMessage({
      encoding: authCodec,
      onmessage: (raw) => {
        preAuthAuthResponses.push(JSON.parse(raw) as CtrlAuthResponse);
      },
    });
    preAuthCtrl!.open(PROTOCOL_VERSION);
    const rogueTcpCh = preAuthMux.createChannel({
      protocol: TCP_MUX_PROTOCOL,
      unique: true,
      handshake: safeUintCodec,
    });
    const rogueOpenMsg = rogueTcpCh!.addMessage({ encoding: safeUintCodec });
    rogueTcpCh!.open(PROTOCOL_VERSION);
    rogueOpenMsg.send(1);
    await isolationClosedQueue.nextMatching(
      (count) => count === 0,
      3_000,
      "pre-auth tcp channel rejected before pre-auth timeout",
    );
    preAuthTcpConn.destroy();
    expect(preAuthAuthResponses).toEqual([]);
    expect(targetServer.connectionCount).toBe(targetConnectionsBefore);

    const witnessClient = new HolepunchP2PClient({
      serverPublicKey: isolationServer.publicKeyB64Url,
      keypair: deriveEd25519KeypairFromSeed(Uint8Array.from(randomBytes(32))),
      pairingSecret: isolationOffer.token.secret,
      dhtHost: dhtNetwork.dhtHost,
      bootstrap: [dhtNetwork.bootstrapAddr],
    });
    activeClients.push(witnessClient);
    const witnessConn = await witnessClient.connect();
    const witnessRes = await fetch(
      `${witnessConn.localBaseUrl}/api/v1/echo-headers?seq=after-isolation`,
    );
    expect(witnessRes.status).toBe(200);
    expect(((await witnessRes.json()) as { seq: string }).seq).toBe(
      "after-isolation",
    );
    await witnessClient.close();
    await isolationServer.stop();

    const dataDir = makeTempDir();
    tempDirs.push(dataDir);
    const sessionClosedQueue = new AsyncQueue<number>();
    const firewallRejectedQueue = new AsyncQueue<string>();
    const authenticatedPeers: string[] = [];

    const server = new HolepunchP2PServer({
      dataDir,
      targetPort: targetServer.port,
      dhtHost: dhtNetwork.dhtHost,
      bootstrap: [dhtNetwork.bootstrapAddr],
      maxConnections: 1,
      preAuthTimeoutMs: 250,
      onPeerAuthenticated: (device) => authenticatedPeers.push(device.deviceId),
      onSessionClosed: () =>
        sessionClosedQueue.push(server.activeConnectionCount),
      onFirewallRejected: (hex) => firewallRejectedQueue.push(hex),
    });
    activeServers.push(server);
    await server.start();

    const offerA = server.createPairingOffer({ deviceName: "Revocable Phone" });

    const lateAuthKey = deriveEd25519KeypairFromSeed(
      Uint8Array.from(randomBytes(32)),
    );
    const lateConn = await dhtNetwork.connectRaw(server.publicKey, lateAuthKey);
    const lateMux = createIsolatedProtomux(lateConn);
    const lateRejectMsg = new AsyncSignal<CtrlAuthResponse>();
    const lateCtrl = lateMux.createChannel({
      protocol: CTRL_PROTOCOL,
      unique: true,
      handshake: safeUintCodec,
    });
    const lateAuthReq = lateCtrl!.addMessage({ encoding: authCodec });
    lateCtrl!.addMessage({
      encoding: authCodec,
      onmessage: (raw) => {
        const parsed = JSON.parse(raw) as CtrlAuthResponse;
        lateRejectMsg.resolve(parsed);
        try {
          lateAuthReq.send(JSON.stringify({ secret: offerA.token.secret }));
        } catch {
          void 0;
        }
      },
    });
    lateCtrl!.open(PROTOCOL_VERSION);
    const timeoutResp = await lateRejectMsg.wait(
      5_000,
      "pre-auth timeout response",
    );
    expect(timeoutResp).toMatchObject({ ok: false, code: "pre_auth_timeout" });
    await sessionClosedQueue.nextMatching(
      (count) => count === 0,
      5_000,
      "late-auth session evicted",
    );
    lateConn.destroy();
    expect(authenticatedPeers).toHaveLength(0);
    expect(server.listDevices()).toHaveLength(0);
    expect(server.registry.hasActivePairingWindow()).toBe(true);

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
      dhtHost: dhtNetwork.dhtHost,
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
      dhtHost: dhtNetwork.dhtHost,
      bootstrap: [dhtNetwork.bootstrapAddr],
      connectTimeoutMs: 10_000,
    });
    activeClients.push(overflowClientB);
    const overflowErr = await overflowClientB.connect().then(
      () => null,
      (err: unknown) => err,
    );
    expect(overflowErr).toBeInstanceOf(Error);
    expect((overflowErr as Error).message).not.toMatch(/Timed out/u);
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

    const offerC = server.createPairingOffer({ deviceName: "Fresh Phone C" });
    const reconnectWhileOpen = new HolepunchP2PClient({
      serverPublicKey: server.publicKeyB64Url,
      keypair: pairedKeyA,
      pairingSecret: offerC.token.secret,
      dhtHost: dhtNetwork.dhtHost,
      bootstrap: [dhtNetwork.bootstrapAddr],
      connectTimeoutMs: 10_000,
    });
    activeClients.push(reconnectWhileOpen);
    const revokedReconnectErr = await reconnectWhileOpen.connect().then(
      () => null,
      (err: unknown) => err,
    );
    expect(revokedReconnectErr).toBeInstanceOf(Error);
    expect((revokedReconnectErr as Error).message).not.toMatch(/Timed out/u);
    const blockedHex = await firewallRejectedQueue.next(
      5_000,
      "firewall rejection of revoked peer during open window",
    );
    expect(blockedHex).toBe(pairedKeyA.publicKeyHex);

    const freshClientC = new HolepunchP2PClient({
      serverPublicKey: server.publicKeyB64Url,
      keypair: deriveEd25519KeypairFromSeed(Uint8Array.from(randomBytes(32))),
      pairingSecret: offerC.token.secret,
      dhtHost: dhtNetwork.dhtHost,
      bootstrap: [dhtNetwork.bootstrapAddr],
    });
    activeClients.push(freshClientC);
    const freshConnected = await freshClientC.connect();
    const freshRes = await fetch(
      `${freshConnected.localBaseUrl}/api/v1/echo-headers?seq=fresh-c`,
    );
    expect(freshRes.status).toBe(200);
    expect(((await freshRes.json()) as { seq: string }).seq).toBe("fresh-c");
    await freshClientC.close();

    const sockEvents = new AsyncQueue<string>();
    const pausedTargetSockets: Socket[] = [];
    const customTarget = net.createServer({ allowHalfOpen: true }, (sock) => {
      activeNetSockets.add(sock);
      sock.pause();
      pausedTargetSockets.push(sock);
      sockEvents.push("open");
      sock.once("close", () => {
        activeNetSockets.delete(sock);
        sockEvents.push("close");
      });
      sock.on("error", () => {});
    });
    activeNetServers.push(customTarget);
    await new Promise<void>((resolve) =>
      customTarget.listen(0, "127.0.0.1", () => resolve()),
    );
    const customTargetPort = (customTarget.address() as AddressInfo).port;

    const muxDir = makeTempDir();
    tempDirs.push(muxDir);
    const muxServer = new HolepunchP2PServer({
      dataDir: muxDir,
      targetPort: customTargetPort,
      dhtHost: dhtNetwork.dhtHost,
      bootstrap: [dhtNetwork.bootstrapAddr],
      maxStreamWritableBytes: 32 * 1024,
      maxTotalWritableBytes: 64 * 1024,
    });
    activeServers.push(muxServer);
    await muxServer.start();
    const muxOffer = muxServer.createPairingOffer();

    const rawPeerKey = deriveEd25519KeypairFromSeed(
      Uint8Array.from(randomBytes(32)),
    );
    const rawPeerConn = await dhtNetwork.connectRaw(
      muxServer.publicKey,
      rawPeerKey,
    );
    const rawPeerMux = createIsolatedProtomux(rawPeerConn);
    const authDone = new AsyncSignal<void>();
    const rawCtrl = rawPeerMux.createChannel({
      protocol: CTRL_PROTOCOL,
      unique: true,
      handshake: safeUintCodec,
      onopen: () => {
        rawCtrlAuthReq.send(JSON.stringify({ secret: muxOffer.token.secret }));
      },
    });
    const rawCtrlAuthReq = rawCtrl!.addMessage({ encoding: authCodec });
    rawCtrl!.addMessage({
      encoding: authCodec,
      onmessage: (raw) => {
        const parsed = JSON.parse(raw) as CtrlAuthResponse;
        if (parsed.ok) authDone.resolve();
        else authDone.reject(new Error(parsed.error ?? "auth failed"));
      },
    });
    rawCtrl!.open(PROTOCOL_VERSION);
    await authDone.wait(10_000, "raw peer auth");

    const tcpOpened = new AsyncSignal<void>();
    const resetQueue = new AsyncQueue<number>();
    const rawTcp = rawPeerMux.createChannel({
      protocol: TCP_MUX_PROTOCOL,
      unique: true,
      handshake: safeUintCodec,
      onopen: () => tcpOpened.resolve(),
    });
    const rawOpenMsg = rawTcp!.addMessage({ encoding: safeUintCodec });
    const rawDataMsg = rawTcp!.addMessage({
      encoding: createTcpDataFrameCodec(MAX_TCP_FRAME_BYTES),
    });
    rawTcp!.addMessage({ encoding: safeUintCodec });
    rawTcp!.addMessage({
      encoding: createTcpResetFrameCodec(),
      onmessage: (frame) => resetQueue.push(frame.streamId),
    });
    rawTcp!.addMessage({ encoding: safeUintCodec });
    rawTcp!.addMessage({ encoding: safeUintCodec });
    rawTcp!.open(PROTOCOL_VERSION);
    await tcpOpened.wait(10_000, "raw tcp channel open");

    rawOpenMsg.send(7);
    expect(await sockEvents.next(5_000, "target socket 7 open")).toBe("open");
    rawOpenMsg.send(7);
    expect(await resetQueue.next(5_000, "duplicate streamId reset")).toBe(7);
    expect(await sockEvents.next(5_000, "target socket 7 closed")).toBe(
      "close",
    );

    rawOpenMsg.send(9);
    expect(await sockEvents.next(5_000, "target socket 9 open")).toBe("open");
    const floodChunk = randomBytes(48 * 1024);
    for (let i = 0; i < 6; i += 1) {
      rawDataMsg.send({ streamId: 9, chunk: floodChunk });
    }
    expect(await resetQueue.next(5_000, "backpressure cap reset")).toBe(9);
    expect(await sockEvents.next(5_000, "target socket 9 closed")).toBe(
      "close",
    );

    rawPeerConn.destroy();
    for (const sock of pausedTargetSockets) {
      sock.destroy();
    }
  });
});

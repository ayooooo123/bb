import { randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertLoopbackIpv4Host,
  assertValidEd25519PublicKey,
  decodePairingUri,
  decodePublicKeyBase64Url,
  deriveEd25519KeypairFromSeed,
  DHT_NODES_CACHE_FILENAME,
  encodePairingUri,
  encodePublicKeyBase64Url,
  HolepunchP2PClient,
  HolepunchP2PServer,
  isValidEd25519PublicKey,
  loadOrCreateP2PKeypair,
  MAX_CACHED_DHT_NODES,
  P2P_KEYPAIR_FILENAME,
  parseRelayThroughKey,
  PEER_REGISTRY_FILENAME,
  PeerRegistry,
  readCachedDhtNodes,
  readP2PStreamBufferedBytes,
  sanitizeDhtNodes,
  writeCachedDhtNodes,
  writeNewP2PKeypair,
} from "../src/index.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "bb-holepunch-p2p-unit-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      chmodSync(dir, 0o700);
    } catch {
      void 0;
    }
    try {
      chmodSync(join(dir, P2P_KEYPAIR_FILENAME), 0o600);
    } catch {
      void 0;
    }
    try {
      chmodSync(join(dir, PEER_REGISTRY_FILENAME), 0o600);
    } catch {
      void 0;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("keypair persistence", () => {
  it("creates, persists with mode 0600, and reloads the same Ed25519 keypair", () => {
    const dir = createTempDir();
    const first = loadOrCreateP2PKeypair(dir);
    const second = loadOrCreateP2PKeypair(dir);

    expect(first.publicKey.byteLength).toBe(32);
    expect(first.secretKey.byteLength).toBe(64);
    expect(second.publicKeyHex).toBe(first.publicKeyHex);
    expect(second.publicKeyB64Url).toBe(first.publicKeyB64Url);

    if (process.platform !== "win32") {
      const mode = statSync(join(dir, P2P_KEYPAIR_FILENAME)).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    const rotated = writeNewP2PKeypair(dir);
    expect(rotated.publicKeyHex).not.toBe(first.publicKeyHex);
    expect(loadOrCreateP2PKeypair(dir).publicKeyHex).toBe(rotated.publicKeyHex);
  });

  it("refuses to regenerate on corrupted, non-regular, or unreadable keypair files", () => {
    const dir = createTempDir();
    const keypairPath = join(dir, P2P_KEYPAIR_FILENAME);
    writeFileSync(keypairPath, "{not-json", { mode: 0o600 });
    expect(() => loadOrCreateP2PKeypair(dir)).toThrow();

    const dirIsDir = createTempDir();
    mkdirSync(join(dirIsDir, P2P_KEYPAIR_FILENAME));
    expect(() => loadOrCreateP2PKeypair(dirIsDir)).toThrow();

    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const dir2 = createTempDir();
      loadOrCreateP2PKeypair(dir2);
      const lockedPath = join(dir2, P2P_KEYPAIR_FILENAME);
      chmodSync(lockedPath, 0o000);
      try {
        expect(() => loadOrCreateP2PKeypair(dir2)).toThrow(
          /refusing to regenerate/u,
        );
      } finally {
        chmodSync(lockedPath, 0o600);
      }
    }
  });
});

describe("pairing URI codec & Ed25519 point validation", () => {
  it("encodes and decodes bb-p2p:// URIs preserving case-sensitive base64url keys", () => {
    const keypair = deriveEd25519KeypairFromSeed(
      Uint8Array.from(randomBytes(32)),
    );
    const secret = randomBytes(24).toString("base64url");
    const uri = encodePairingUri({
      serverPublicKey: keypair.publicKey,
      pairingSecret: secret,
      accessCode: "ABCD-EFGH",
    });

    expect(uri.startsWith(`bb-p2p://${keypair.publicKeyB64Url}?`)).toBe(true);
    const decoded = decodePairingUri(uri);
    expect(decoded.serverPublicKeyHex).toBe(keypair.publicKeyHex);
    expect(decoded.serverPublicKeyB64Url).toBe(keypair.publicKeyB64Url);
    expect(decoded.pairingSecret).toBe(secret);
    expect(decoded.accessCode).toBe("ABCD-EFGH");

    const uriNoCode = encodePairingUri({
      serverPublicKey: keypair.publicKeyB64Url,
      pairingSecret: secret,
    });
    const decodedNoCode = decodePairingUri(uriNoCode);
    expect(decodedNoCode.accessCode).toBeUndefined();
  });

  it("rejects malformed URIs, non-canonical base64url, small-order, and off-curve Ed25519 points", () => {
    const validKeypair = deriveEd25519KeypairFromSeed(
      Uint8Array.from(randomBytes(32)),
    );
    const validKey = encodePublicKeyBase64Url(validKeypair.publicKey);
    const secret = randomBytes(24).toString("base64url");

    expect(() => decodePairingUri(`https://${validKey}?p=${secret}`)).toThrow();
    expect(() => decodePairingUri(`bb-p2p://${validKey}`)).toThrow();
    expect(() =>
      decodePairingUri(`bb-p2p://${validKey}/extra?p=${secret}`),
    ).toThrow();
    expect(() =>
      decodePairingUri(`bb-p2p://${validKey}?p=${secret}#frag`),
    ).toThrow();
    expect(() => decodePairingUri(`bb-p2p://too-short?p=${secret}`)).toThrow();
    expect(() => decodePairingUri(`bb-p2p://${validKey}?p=short`)).toThrow();
    expect(() =>
      decodePublicKeyBase64Url(`${validKey.slice(0, 42)}B`),
    ).toThrow();

    const zeroKey = new Uint8Array(32);
    expect(isValidEd25519PublicKey(zeroKey)).toBe(false);
    expect(() => assertValidEd25519PublicKey(zeroKey)).toThrow(
      /Invalid Ed25519/u,
    );
    expect(() =>
      decodePairingUri(
        `bb-p2p://${Buffer.from(zeroKey).toString("base64url")}?p=${secret}`,
      ),
    ).toThrow(/Invalid Ed25519/u);

    const torsionHexes = [
      "0100000000000000000000000000000000000000000000000000000000000000",
      "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
      "0000000000000000000000000000000000000000000000000000000000000000",
      "0000000000000000000000000000000000000000000000000000000000000080",
      "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
      "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
      "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
      "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
    ];
    for (const torsionHex of torsionHexes) {
      const torsionBytes = Uint8Array.from(Buffer.from(torsionHex, "hex"));
      expect(isValidEd25519PublicKey(torsionBytes)).toBe(false);
    }

    const p = (1n << 255n) - 19n;
    const validPub = validKeypair.publicKey;
    let validY = 0n;
    for (let i = 31; i >= 0; i -= 1) {
      const byte = i === 31 ? validPub[i]! & 0x7f : validPub[i]!;
      validY = (validY << 8n) | BigInt(byte);
    }
    const mixedY = (p - validY) % p;
    const mixedOrderBytes = new Uint8Array(32);
    let tmp = mixedY;
    for (let i = 0; i < 32; i += 1) {
      mixedOrderBytes[i] = Number(tmp & 0xffn);
      tmp >>= 8n;
    }
    if ((validPub[31]! & 0x80) === 0) {
      mixedOrderBytes[31] = mixedOrderBytes[31]! | 0x80;
    }
    expect(isValidEd25519PublicKey(mixedOrderBytes)).toBe(false);
    expect(() =>
      decodePairingUri(
        `bb-p2p://${Buffer.from(mixedOrderBytes).toString("base64url")}?p=${secret}`,
      ),
    ).toThrow(/Invalid Ed25519/u);

    const nonCanonicalY = new Uint8Array(32).fill(0xff);
    nonCanonicalY[31] = 0x7f;
    expect(isValidEd25519PublicKey(nonCanonicalY)).toBe(false);

    const offCurve = new Uint8Array(32);
    offCurve[0] = 0x02;
    expect(isValidEd25519PublicKey(offCurve)).toBe(false);
    expect(() =>
      decodePublicKeyBase64Url(Buffer.from(offCurve).toString("base64url")),
    ).toThrow(/Invalid Ed25519/u);
  });
});

describe("strict literal 127.0.0.1 loopback guards & offer pre-validation", () => {
  it("rejects non-127.0.0.1 host overrides on server and client", () => {
    const dir = createTempDir();
    const keypair = deriveEd25519KeypairFromSeed(
      Uint8Array.from(randomBytes(32)),
    );

    expect(assertLoopbackIpv4Host("127.0.0.1", "test")).toBe("127.0.0.1");
    for (const badHost of ["0.0.0.0", "localhost", "::1", "127.0.0.2"]) {
      expect(() => assertLoopbackIpv4Host(badHost, "test")).toThrow(
        /127\.0\.0\.1/u,
      );
      expect(
        () =>
          new HolepunchP2PServer({
            dataDir: dir,
            targetPort: 38886,
            targetHost: badHost,
          }),
      ).toThrow(/127\.0\.0\.1/u);
      expect(
        () =>
          new HolepunchP2PClient({
            serverPublicKey: keypair.publicKey,
            localHost: badHost,
          }),
      ).toThrow(/127\.0\.0\.1/u);
    }
  });

  it("validates pairing offer arguments before opening a pairing window", () => {
    const dir = createTempDir();
    const server = new HolepunchP2PServer({
      dataDir: dir,
      targetPort: 38886,
    });

    expect(() => server.createPairingOffer({ accessCode: "   " })).toThrow(
      /Access code/u,
    );
    expect(() => server.createPairingOffer({ deviceName: "   " })).toThrow(
      /Device name/u,
    );
    expect(() => server.createPairingOffer({ ttlMs: 0 })).toThrow(/TTL/u);
    expect(server.registry.hasActivePairingWindow()).toBe(false);
    expect(server.registry.activePairingTokenCount()).toBe(0);
  });
});

describe("DHT bootstrap cache", () => {
  it("persists up to 64 unique valid nodes atomically across concurrent writes and parses relayThrough keys", async () => {
    const dir = createTempDir();
    const candidates = Array.from({ length: 80 }, (_, index) => ({
      host: `127.0.0.${(index % 200) + 1}`,
      port: 10_000 + index,
    }));
    candidates.push(candidates[0]!);
    candidates.push({ host: "", port: 1234 });
    candidates.push({ host: "127.0.0.1", port: 0 });

    await Promise.all([
      writeCachedDhtNodes(dir, candidates),
      writeCachedDhtNodes(dir, candidates.slice(0, 10)),
      writeCachedDhtNodes(dir, candidates),
    ]);
    const loaded = await readCachedDhtNodes(dir);
    expect(loaded.length).toBeGreaterThan(0);
    expect(loaded.length).toBeLessThanOrEqual(MAX_CACHED_DHT_NODES);

    await writeCachedDhtNodes(dir, candidates);
    const reloaded = await readCachedDhtNodes(dir);
    expect(reloaded).toHaveLength(MAX_CACHED_DHT_NODES);
    expect(reloaded[0]).toEqual({ host: "127.0.0.1", port: 10_000 });

    if (process.platform !== "win32") {
      const mode = statSync(join(dir, DHT_NODES_CACHE_FILENAME)).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    const sanitized = sanitizeDhtNodes([
      { host: "127.0.0.1", port: 9999 },
      null,
      { host: "bad", port: 70_000 },
    ]);
    expect(sanitized).toEqual([{ host: "127.0.0.1", port: 9999 }]);

    const key = deriveEd25519KeypairFromSeed(Uint8Array.from(randomBytes(32)));
    expect(
      Buffer.from(parseRelayThroughKey(key.publicKeyHex)!).toString("hex"),
    ).toBe(key.publicKeyHex);
    expect(
      Buffer.from(parseRelayThroughKey(key.publicKeyB64Url)!).toString("hex"),
    ).toBe(key.publicKeyHex);
    expect(
      Buffer.from(parseRelayThroughKey(key.publicKeyB64)!).toString("hex"),
    ).toBe(key.publicKeyHex);
    expect(parseRelayThroughKey("not-a-key")).toBeNull();
  });
});

describe("PeerRegistry", () => {
  it("enforces single-use tokens, TTL expiry, 0600 persistence, revoked-key denial, and explicit re-approval", () => {
    const dir = createTempDir();
    let currentTime = 1_700_000_000_000;
    const revokedIds: string[] = [];

    const registry = new PeerRegistry({
      dataDir: dir,
      now: () => currentTime,
      onRevoke: (device) => revokedIds.push(device.deviceId),
    });

    const peerKey = deriveEd25519KeypairFromSeed(
      Uint8Array.from(randomBytes(32)),
    );
    expect(registry.hasActivePairingWindow()).toBe(false);
    expect(registry.isPeerAllowed(peerKey.publicKey)).toBe(false);
    expect(registry.isPeerRevoked(peerKey.publicKey)).toBe(false);

    const expiredToken = registry.createPairingToken({
      ttlMs: 1_000,
      deviceName: "Expired Phone",
    });
    expect(registry.hasActivePairingWindow()).toBe(true);
    currentTime += 1_500;
    expect(registry.hasActivePairingWindow()).toBe(false);
    const expiredResult = registry.redeemPairingToken(
      expiredToken.secret,
      peerKey.publicKey,
    );
    expect(expiredResult.ok).toBe(false);

    const token = registry.createPairingToken({
      ttlMs: 60_000,
      deviceName: "Test Phone",
    });
    const redeemed = registry.redeemPairingToken(
      token.secret,
      peerKey.publicKey,
      "My Pixel",
    );
    expect(redeemed.ok).toBe(true);
    if (!redeemed.ok) {
      throw new Error("expected redemption to succeed");
    }
    expect(redeemed.device.name).toBe("My Pixel");
    expect(registry.isPeerAllowed(peerKey.publicKey)).toBe(true);

    const reuse = registry.redeemPairingToken(token.secret, peerKey.publicKey);
    expect(reuse).toEqual({
      ok: false,
      code: "invalid_token",
      error: "Pairing token is invalid or has already been used",
    });

    if (process.platform !== "win32") {
      const mode = statSync(join(dir, PEER_REGISTRY_FILENAME)).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    const reloaded = new PeerRegistry({ dataDir: dir, now: () => currentTime });
    expect(reloaded.isPeerAllowed(peerKey.publicKey)).toBe(true);
    expect(reloaded.listDevices()).toHaveLength(1);

    const revoked = registry.revokeDevice(redeemed.device.deviceId);
    expect(revoked?.revokedAt).toBe(currentTime);
    expect(revokedIds).toEqual([redeemed.device.deviceId]);
    expect(registry.isPeerAllowed(peerKey.publicKey)).toBe(false);
    expect(registry.isPeerRevoked(peerKey.publicKey)).toBe(true);
    expect(registry.listDevices()).toHaveLength(0);
    expect(registry.listDevices({ includeRevoked: true })).toHaveLength(1);

    const genericInvite = registry.createPairingToken({ ttlMs: 60_000 });
    const deniedRePair = registry.redeemPairingToken(
      genericInvite.secret,
      peerKey.publicKey,
    );
    expect(deniedRePair).toEqual({
      ok: false,
      code: "peer_revoked",
      error: "Peer key has been revoked and requires explicit re-approval",
    });
    expect(registry.isPeerAllowed(peerKey.publicKey)).toBe(false);
    expect(registry.activePairingTokenCount()).toBe(1);

    const reapproved = registry.reapproveDevice(redeemed.device.deviceId);
    expect(reapproved?.revokedAt).toBeNull();
    expect(registry.isPeerAllowed(peerKey.publicKey)).toBe(true);
    expect(registry.isPeerRevoked(peerKey.publicKey)).toBe(false);
  });

  it("fails closed on redeem persistence failure and still revokes/disconnects in memory on revoke persistence failure", () => {
    const dir = createTempDir();
    const revokedCallbacks: string[] = [];
    const registry = new PeerRegistry({
      dataDir: dir,
      onRevoke: (device) => revokedCallbacks.push(device.deviceId),
    });

    const peerA = deriveEd25519KeypairFromSeed(
      Uint8Array.from(randomBytes(32)),
    );
    const peerB = deriveEd25519KeypairFromSeed(
      Uint8Array.from(randomBytes(32)),
    );
    const tokenA = registry.createPairingToken({ deviceName: "Peer A" });
    const pairedA = registry.redeemPairingToken(tokenA.secret, peerA.publicKey);
    expect(pairedA.ok).toBe(true);
    if (!pairedA.ok) {
      throw new Error("expected peer A pairing");
    }

    const tokenB = registry.createPairingToken({ deviceName: "Peer B" });
    const registryPath = join(dir, PEER_REGISTRY_FILENAME);
    rmSync(registryPath, { force: true });
    mkdirSync(registryPath);
    writeFileSync(join(registryPath, "blocker"), "locked");

    try {
      const failedRedeem = registry.redeemPairingToken(
        tokenB.secret,
        peerB.publicKey,
      );
      expect(failedRedeem.ok).toBe(false);
      if (!failedRedeem.ok) {
        expect(failedRedeem.code).toBe("persistence_failed");
      }
      expect(registry.isPeerAllowed(peerB.publicKey)).toBe(false);

      expect(() => registry.revokeDevice(pairedA.device.deviceId)).toThrow();
      expect(revokedCallbacks).toEqual([pairedA.device.deviceId]);
      expect(registry.isPeerAllowed(peerA.publicKey)).toBe(false);
      expect(registry.isPeerRevoked(peerA.publicKey)).toBe(true);
    } finally {
      rmSync(registryPath, { recursive: true, force: true });
    }

    const retried = registry.revokeDevice(pairedA.device.deviceId);
    expect(retried?.revokedAt).not.toBeNull();
    const reloaded = new PeerRegistry({ dataDir: dir });
    expect(reloaded.isPeerRevoked(peerA.publicKey)).toBe(true);
  });
});

describe("readP2PStreamBufferedBytes", () => {
  it("sums Protomux batch, streamx queue, rawStream, and UDX inflight bytes", () => {
    const fakeStream = {
      _writableState: { buffered: 100 },
      _rawStream: {
        writableLength: 200,
        inflight: 300,
        _wreqs: [{ buffer: new Uint8Array(450) }],
      },
    };
    const fakeMux = {
      _batch: [{}],
      _batchState: { end: 50 },
    };
    expect(readP2PStreamBufferedBytes(fakeStream, fakeMux)).toBe(
      50 + 100 + 200 + 450,
    );
    expect(
      readP2PStreamBufferedBytes({ destroyed: true, writableLength: 999 }),
    ).toBe(0);
  });
});

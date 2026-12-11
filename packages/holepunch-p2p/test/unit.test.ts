import { randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  decodePairingUri,
  decodePublicKeyBase64Url,
  deriveEd25519KeypairFromSeed,
  DHT_NODES_CACHE_FILENAME,
  encodePairingUri,
  encodePublicKeyBase64Url,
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
      chmodSync(join(dir, P2P_KEYPAIR_FILENAME), 0o600);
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

  it("refuses to regenerate on unreadable or corrupted keypair files", () => {
    const dir = createTempDir();
    const keypairPath = join(dir, P2P_KEYPAIR_FILENAME);
    writeFileSync(keypairPath, "{not-json", { mode: 0o600 });
    expect(() => loadOrCreateP2PKeypair(dir)).toThrow();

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

describe("pairing URI codec", () => {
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

  it("rejects malformed URIs and non-canonical 32-byte keys", () => {
    const validKey = encodePublicKeyBase64Url(Uint8Array.from(randomBytes(32)));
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
  });
});

describe("DHT bootstrap cache", () => {
  it("persists up to 64 unique valid nodes atomically and parses relayThrough keys", async () => {
    const dir = createTempDir();
    const candidates = Array.from({ length: 80 }, (_, index) => ({
      host: `127.0.0.${(index % 200) + 1}`,
      port: 10_000 + index,
    }));
    candidates.push(candidates[0]!);
    candidates.push({ host: "", port: 1234 });
    candidates.push({ host: "127.0.0.1", port: 0 });

    await writeCachedDhtNodes(dir, candidates);
    const loaded = await readCachedDhtNodes(dir);
    expect(loaded).toHaveLength(MAX_CACHED_DHT_NODES);
    expect(loaded[0]).toEqual({ host: "127.0.0.1", port: 10_000 });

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
  it("enforces single-use tokens, TTL expiry, 0600 persistence, and revocation callbacks", () => {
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
    expect(registry.listDevices()).toHaveLength(0);
    expect(registry.listDevices({ includeRevoked: true })).toHaveLength(1);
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

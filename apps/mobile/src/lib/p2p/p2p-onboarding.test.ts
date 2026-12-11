import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  createFakeDpopServer,
  nodeDeviceCrypto,
} from "../device-auth/fake-dpop-server";
import { createMobileFetch } from "../sdk/mobile-fetch";
import {
  createP2POnboardingSession,
  decodeP2PPairingUri,
  deterministicP2PLocalPort,
  encodeP2PPairingUri,
  encodeP2PPublicKeyBase64Url,
  p2pLoopbackUrl,
  type ActiveP2PTunnel,
  type EnsureP2PTunnelOptions,
  type P2PPairingUriPayload,
} from "./index";

function generateServerKey(): { bytes: Uint8Array; b64Url: string } {
  const { publicKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const bytes = Uint8Array.from(spki.subarray(spki.byteLength - 32));
  return { bytes, b64Url: encodeP2PPublicKeyBase64Url(bytes) };
}

function makePayload(
  keyBytes: Uint8Array,
  pairingSecret: string,
  accessCode?: string,
): P2PPairingUriPayload {
  return decodeP2PPairingUri(
    encodeP2PPairingUri({
      serverPublicKey: keyBytes,
      pairingSecret,
      ...(accessCode === undefined ? {} : { accessCode }),
    }),
  );
}

describe("createP2POnboardingSession", () => {
  it("retains redeemed P2P tunnel and HTTP device credential across transient discovery failures without replaying ?p= or ?c=", async () => {
    const serverA = generateServerKey();
    const keyA = serverA.b64Url;
    const portA = deterministicP2PLocalPort(keyA);
    const baseUrlA = p2pLoopbackUrl(portA);

    const dpop = createFakeDpopServer({
      validCode: "ABCDE-FGHJK",
      now: Date.now,
    });

    let healthAttempts = 0;
    const baseFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const parsed = new URL(url);
      expect(new Headers(init?.headers).get("X-BB-P2P-Token")).toBe("tok_a");
      if (parsed.pathname === "/health") {
        healthAttempts += 1;
        if (healthAttempts === 1) {
          throw new Error("Transient loopback hiccup");
        }
      }
      return dpop.fetch(input, init);
    };

    const ensureCalls: EnsureP2PTunnelOptions[] = [];
    const controller = {
      isAvailable: () => true,
      ensureTunnel: vi.fn(
        async (options: EnsureP2PTunnelOptions): Promise<ActiveP2PTunnel> => {
          ensureCalls.push(options);
          return {
            tunnelId: 1,
            serverPublicKey: options.serverPublicKey,
            localPort: portA,
            localBaseUrl: baseUrlA,
            clientPublicKey: "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC",
            deviceId: "dev_a",
            loopbackToken: "tok_a",
            status: "ready",
          };
        },
      ),
    };

    const session = createP2POnboardingSession({
      controller,
      crypto: nodeDeviceCrypto,
      baseFetch,
      wrapMobileFetch: (fetchImpl) => createMobileFetch(fetchImpl),
      deviceName: "Pixel Test",
      deviceLabel: "bb mobile on Pixel Test",
    });

    const payloadA = makePayload(
      serverA.bytes,
      "one_time_p2p_secret_1234567890",
      "ABCDE-FGHJK",
    );

    const first = await session.connectUri(payloadA);
    expect(first.check.kind).toBe("failed");
    expect(ensureCalls).toHaveLength(1);
    expect(ensureCalls[0]?.pairingSecret).toBe(
      "one_time_p2p_secret_1234567890",
    );
    expect(
      dpop.calls.filter(
        (call) => call === "POST /api/v1/access/pairings/redeem",
      ),
    ).toHaveLength(1);
    expect(session.getRetained(keyA)?.redeemedDevice?.credentialId).toBe(
      "acc_phone",
    );

    const retry = await session.connectUri(payloadA);
    expect(retry.check.kind).toBe("ready");
    if (retry.check.kind !== "ready") throw new Error("expected ready");
    expect(retry.check.device?.credentialId).toBe("acc_phone");
    expect(ensureCalls).toHaveLength(2);
    expect(ensureCalls[1]?.pairingSecret).toBeUndefined();
    expect(
      dpop.calls.filter(
        (call) => call === "POST /api/v1/access/pairings/redeem",
      ),
    ).toHaveLength(1);
  });

  it("keys retained onboarding state by serverPublicKey so switching peers does not overwrite Peer A", async () => {
    const serverA = generateServerKey();
    const serverB = generateServerKey();
    const keyA = serverA.b64Url;
    const keyB = serverB.b64Url;
    const portA = deterministicP2PLocalPort(keyA);
    const portB = deterministicP2PLocalPort(keyB);

    const dpopA = createFakeDpopServer({
      validCode: "AAAAA-BBBBB",
      now: Date.now,
    });
    const dpopB = createFakeDpopServer({
      validCode: "CCCCC-DDDDD",
      now: Date.now,
    });

    let failAHealthOnce = true;
    const baseFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const parsed = new URL(url);
      if (Number(parsed.port) === portA) {
        if (parsed.pathname === "/health" && failAHealthOnce) {
          failAHealthOnce = false;
          throw new Error("Peer A probe failed");
        }
        return dpopA.fetch(input, init);
      }
      return dpopB.fetch(input, init);
    };

    const ensureCalls: EnsureP2PTunnelOptions[] = [];
    const controller = {
      isAvailable: () => true,
      ensureTunnel: vi.fn(
        async (options: EnsureP2PTunnelOptions): Promise<ActiveP2PTunnel> => {
          ensureCalls.push(options);
          const isA = options.serverPublicKey === keyA;
          const port = isA ? portA : portB;
          return {
            tunnelId: isA ? 1 : 2,
            serverPublicKey: options.serverPublicKey,
            localPort: port,
            localBaseUrl: p2pLoopbackUrl(port),
            clientPublicKey: "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC",
            deviceId: isA ? "dev_a" : "dev_b",
            loopbackToken: isA ? "tok_a" : "tok_b",
            status: "ready",
          };
        },
      ),
    };

    const session = createP2POnboardingSession({
      controller,
      crypto: nodeDeviceCrypto,
      baseFetch,
      wrapMobileFetch: (fetchImpl) => createMobileFetch(fetchImpl),
      deviceName: "Pixel Test",
      deviceLabel: "bb mobile on Pixel Test",
    });

    const payloadA = makePayload(
      serverA.bytes,
      "secret_peer_a_1234567890",
      "AAAAA-BBBBB",
    );
    const payloadB = makePayload(
      serverB.bytes,
      "secret_peer_b_1234567890",
      "CCCCC-DDDDD",
    );

    const firstA = await session.connectUri(payloadA);
    expect(firstA.check.kind).toBe("failed");

    const firstB = await session.connectUri(payloadB);
    expect(firstB.check.kind).toBe("ready");
    session.clearPeer(keyB);

    expect(session.getRetained(keyA)?.redeemedDevice?.credentialId).toBe(
      "acc_phone",
    );
    expect(session.getRetained(keyB)).toBeNull();

    const retryA = await session.connectUri(payloadA);
    expect(retryA.check.kind).toBe("ready");
    expect(ensureCalls[2]?.serverPublicKey).toBe(keyA);
    expect(ensureCalls[2]?.pairingSecret).toBeUndefined();
    expect(
      dpopA.calls.filter(
        (call) => call === "POST /api/v1/access/pairings/redeem",
      ),
    ).toHaveLength(1);
  });

  it("retains manual redeemCode device credentials across transient discovery failures", async () => {
    const keyA = generateServerKey().b64Url;
    const portA = deterministicP2PLocalPort(keyA);
    const dpop = createFakeDpopServer({
      validCode: "ZZZZZ-YYYYY",
      now: Date.now,
    });

    let configAttempts = 0;
    const baseFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const parsed = new URL(url);
      if (parsed.pathname === "/api/v1/system/config") {
        configAttempts += 1;
        if (configAttempts === 1) {
          throw new Error("Transient config error");
        }
      }
      return dpop.fetch(input, init);
    };

    const controller = {
      isAvailable: () => true,
      ensureTunnel: vi.fn(
        async (options: EnsureP2PTunnelOptions): Promise<ActiveP2PTunnel> => ({
          tunnelId: 7,
          serverPublicKey: options.serverPublicKey,
          localPort: portA,
          localBaseUrl: p2pLoopbackUrl(portA),
          clientPublicKey: "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC",
          deviceId: "dev_manual",
          loopbackToken: "tok_manual",
          status: "ready",
        }),
      ),
    };

    const session = createP2POnboardingSession({
      controller,
      crypto: nodeDeviceCrypto,
      baseFetch,
      wrapMobileFetch: (fetchImpl) => createMobileFetch(fetchImpl),
      deviceName: "Pixel Test",
      deviceLabel: "bb mobile on Pixel Test",
    });

    const first = await session.redeemCode(
      { serverPublicKey: keyA, localPort: portA },
      "ZZZZZ-YYYYY",
    );
    expect(first.check.kind).toBe("failed");

    const retry = await session.redeemCode(
      { serverPublicKey: keyA, localPort: portA },
      "ZZZZZ-YYYYY",
    );
    expect(retry.check.kind).toBe("ready");
    expect(
      dpop.calls.filter(
        (call) => call === "POST /api/v1/access/pairings/redeem",
      ),
    ).toHaveLength(1);
  });
});

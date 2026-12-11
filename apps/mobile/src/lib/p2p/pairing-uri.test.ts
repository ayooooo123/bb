import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  P2P_LOCAL_PORT_MAX,
  P2P_LOCAL_PORT_MIN,
  PAIRING_URI_SCHEME,
  decodeP2PPairingUri,
  decodeP2PPublicKeyBase64Url,
  deterministicP2PLocalPort,
  encodeP2PPairingUri,
  encodeP2PPublicKeyBase64Url,
  isP2PPairingUri,
  isValidEd25519PublicKey,
  isValidP2PPublicKeyB64Url,
  p2pLoopbackUrl,
  tryDecodeP2PPairingUri,
} from "./index";

function generateEd25519PublicKey(): Uint8Array {
  const { publicKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  return Uint8Array.from(spki.subarray(spki.byteLength - 32));
}

describe("mobile P2P pairing URI & deterministic port", () => {
  it("encodes and decodes bb-p2p:// URIs with and without an access code", () => {
    const pubKey = generateEd25519PublicKey();
    const pubB64Url = encodeP2PPublicKeyBase64Url(pubKey);
    const secret = "AbCdEf0123456789_secretToken-99";

    const uriNoCode = encodeP2PPairingUri({
      serverPublicKey: pubKey,
      pairingSecret: secret,
    });
    expect(isP2PPairingUri(uriNoCode)).toBe(true);
    expect(uriNoCode).toBe(`${PAIRING_URI_SCHEME}://${pubB64Url}?p=${secret}`);

    const decodedNoCode = decodeP2PPairingUri(uriNoCode);
    expect(decodedNoCode.serverPublicKeyB64Url).toBe(pubB64Url);
    expect(decodedNoCode.serverPublicKeyHex).toBe(
      Buffer.from(pubKey).toString("hex"),
    );
    expect(decodedNoCode.pairingSecret).toBe(secret);
    expect(decodedNoCode.accessCode).toBeUndefined();

    const uriWithCode = encodeP2PPairingUri({
      serverPublicKey: pubB64Url,
      pairingSecret: secret,
      accessCode: "  ABCD-EFGH  ",
    });
    const decodedWithCode = decodeP2PPairingUri(`  ${uriWithCode}  `);
    expect(decodedWithCode.serverPublicKeyB64Url).toBe(pubB64Url);
    expect(decodedWithCode.pairingSecret).toBe(secret);
    expect(decodedWithCode.accessCode).toBe("ABCD-EFGH");
  });

  it("accepts trailing slash on authority and case-insensitive scheme", () => {
    const pubKey = generateEd25519PublicKey();
    const pubB64Url = encodeP2PPublicKeyBase64Url(pubKey);
    const secret = "0123456789abcdef0123456789abcdef";

    const parsed = decodeP2PPairingUri(
      `BB-P2P://${pubB64Url}/?p=${secret}&c=12345-67890`,
    );
    expect(parsed.serverPublicKeyB64Url).toBe(pubB64Url);
    expect(parsed.pairingSecret).toBe(secret);
    expect(parsed.accessCode).toBe("12345-67890");
  });

  it("rejects malformed schemes, fragments, paths, and invalid pairing secrets", () => {
    const pubB64Url = encodeP2PPublicKeyBase64Url(generateEd25519PublicKey());
    const secret = "0123456789abcdef0123456789abcdef";

    expect(isP2PPairingUri("https://example.com")).toBe(false);
    expect(() =>
      decodeP2PPairingUri(`https://${pubB64Url}?p=${secret}`),
    ).toThrow(/bb-p2p:\/\//u);
    expect(() =>
      decodeP2PPairingUri(`bb-p2p://${pubB64Url}?p=${secret}#frag`),
    ).toThrow(/fragment/u);
    expect(() =>
      decodeP2PPairingUri(`bb-p2p://${pubB64Url}/extra?p=${secret}`),
    ).toThrow(/path/u);
    expect(() => decodeP2PPairingUri(`bb-p2p://${pubB64Url}`)).toThrow(
      /query parameters/u,
    );
    expect(() => decodeP2PPairingUri(`bb-p2p://${pubB64Url}?p=short`)).toThrow(
      /pairing secret/u,
    );
    expect(tryDecodeP2PPairingUri("not-a-uri")).toBeNull();
  });

  it("rejects invalid Ed25519 public keys (identity, small-order, non-canonical base64url)", () => {
    const identity = new Uint8Array(32);
    identity[0] = 1;
    expect(isValidEd25519PublicKey(identity)).toBe(false);

    const order2 = new Uint8Array(32).fill(0xff);
    order2[0] = 0xec;
    order2[31] = 0x7f;
    expect(isValidEd25519PublicKey(order2)).toBe(false);

    const validB64Url = encodeP2PPublicKeyBase64Url(generateEd25519PublicKey());
    const lastChar = validB64Url[42]!;
    const alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const nonCanonicalChar = alphabet[(alphabet.indexOf(lastChar) | 1) & 63]!;
    const nonCanonical = `${validB64Url.slice(0, 42)}${nonCanonicalChar}`;
    expect(isValidP2PPublicKeyB64Url(nonCanonical)).toBe(false);
    expect(() => decodeP2PPublicKeyBase64Url(nonCanonical)).toThrow();
  });

  it("allocates deterministic loopback ports in 49152..64999", () => {
    const ports = new Set<number>();
    for (let i = 0; i < 20; i += 1) {
      const key = encodeP2PPublicKeyBase64Url(generateEd25519PublicKey());
      const portA = deterministicP2PLocalPort(key);
      const portB = deterministicP2PLocalPort(key);
      expect(portA).toBe(portB);
      expect(portA).toBeGreaterThanOrEqual(P2P_LOCAL_PORT_MIN);
      expect(portA).toBeLessThanOrEqual(P2P_LOCAL_PORT_MAX);
      expect(p2pLoopbackUrl(portA)).toBe(`http://127.0.0.1:${portA}`);
      ports.add(portA);
    }
    expect(ports.size).toBeGreaterThan(15);
    expect(() => deterministicP2PLocalPort("   ")).toThrow();
    expect(() => p2pLoopbackUrl(0)).toThrow();
    expect(() => p2pLoopbackUrl(70_000)).toThrow();
  });
});

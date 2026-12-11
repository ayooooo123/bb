export const PAIRING_URI_SCHEME = "bb-p2p";
const CANONICAL_B64URL_32B_RE = /^[A-Za-z0-9_-]{43}$/u;
const PAIRING_SECRET_RE = /^[A-Za-z0-9_-]{16,128}$/u;

export interface PairingUriPayload {
  serverPublicKey: Uint8Array;
  serverPublicKeyB64Url: string;
  serverPublicKeyHex: string;
  pairingSecret: string;
  accessCode?: string;
}

export interface EncodePairingUriInput {
  serverPublicKey: Uint8Array | string;
  pairingSecret: string;
  accessCode?: string;
}

export function encodePublicKeyBase64Url(publicKey: Uint8Array): string {
  if (publicKey.byteLength !== 32) {
    throw new Error(
      `Expected 32-byte Ed25519 public key, received ${publicKey.byteLength} bytes`,
    );
  }
  return Buffer.from(publicKey).toString("base64url");
}

export function decodePublicKeyBase64Url(encoded: string): Uint8Array {
  if (!CANONICAL_B64URL_32B_RE.test(encoded)) {
    throw new Error("Invalid canonical base64url Ed25519 public key");
  }
  const decoded = Buffer.from(encoded, "base64url");
  if (decoded.byteLength !== 32 || decoded.toString("base64url") !== encoded) {
    throw new Error("Non-canonical base64url Ed25519 public key");
  }
  return Uint8Array.from(decoded);
}

export function encodePairingUri(input: EncodePairingUriInput): string {
  const serverPublicKeyB64Url =
    typeof input.serverPublicKey === "string"
      ? encodePublicKeyBase64Url(
          decodePublicKeyBase64Url(input.serverPublicKey),
        )
      : encodePublicKeyBase64Url(input.serverPublicKey);

  if (!PAIRING_SECRET_RE.test(input.pairingSecret)) {
    throw new Error("Invalid pairing secret format");
  }

  const params = new URLSearchParams();
  params.set("p", input.pairingSecret);
  if (input.accessCode !== undefined) {
    const trimmedCode = input.accessCode.trim();
    if (trimmedCode.length === 0) {
      throw new Error("Access code must not be empty when provided");
    }
    params.set("c", trimmedCode);
  }
  return `${PAIRING_URI_SCHEME}://${serverPublicKeyB64Url}?${params.toString()}`;
}

export function decodePairingUri(rawUri: string): PairingUriPayload {
  const trimmed = rawUri.trim();
  const schemePrefix = `${PAIRING_URI_SCHEME}://`;
  if (!trimmed.toLowerCase().startsWith(schemePrefix)) {
    throw new Error(`Expected ${PAIRING_URI_SCHEME}:// URI`);
  }
  const rest = trimmed.slice(schemePrefix.length);
  if (rest.includes("#")) {
    throw new Error("Pairing URI must not contain a fragment");
  }
  const queryIndex = rest.indexOf("?");
  if (queryIndex < 0) {
    throw new Error("Pairing URI is missing required query parameters");
  }
  const authorityPart = rest.slice(0, queryIndex);
  const queryPart = rest.slice(queryIndex + 1);

  let authority = authorityPart;
  if (authority.endsWith("/")) {
    authority = authority.slice(0, -1);
  }
  if (authority.includes("/")) {
    throw new Error("Pairing URI must not contain a path");
  }

  const serverPublicKey = decodePublicKeyBase64Url(authority);
  const params = new URLSearchParams(queryPart);
  const pairingSecret = params.get("p");
  if (pairingSecret === null || !PAIRING_SECRET_RE.test(pairingSecret)) {
    throw new Error("Pairing URI has missing or invalid pairing secret");
  }
  const accessCodeParam = params.get("c");
  const accessCode =
    accessCodeParam !== null && accessCodeParam.trim().length > 0
      ? accessCodeParam.trim()
      : undefined;

  return {
    serverPublicKey,
    serverPublicKeyB64Url: authority,
    serverPublicKeyHex: Buffer.from(serverPublicKey).toString("hex"),
    pairingSecret,
    ...(accessCode === undefined ? {} : { accessCode }),
  };
}

export const PAIRING_URI_SCHEME = "bb-p2p";

const CANONICAL_B64URL_32B_RE = /^[A-Za-z0-9_-]{43}$/u;
const PAIRING_SECRET_RE = /^[A-Za-z0-9_-]{16,128}$/u;
const B64URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const B64URL_DECODE_TABLE = new Int16Array(128).fill(-1);
for (let i = 0; i < B64URL_ALPHABET.length; i += 1) {
  B64URL_DECODE_TABLE[B64URL_ALPHABET.charCodeAt(i)] = i;
}

const ED25519_P = (1n << 255n) - 19n;
const ED25519_L = (1n << 252n) + 27742317777372353535851937790883648493n;
const ED25519_D =
  37095705934669439343138083508754565189542113879843219016388785533085940283555n;
const ED25519_2D = (2n * ED25519_D) % ED25519_P;
const ED25519_SQRT_M1 =
  19681161376707505956807079304988542015446066515923890162744021073123829784752n;
const ED25519_P_MINUS_5_DIV_8 = (ED25519_P - 5n) / 8n;

type ExtendedPoint = [bigint, bigint, bigint, bigint];

export interface P2PPairingUriPayload {
  serverPublicKey: Uint8Array;
  serverPublicKeyB64Url: string;
  serverPublicKeyHex: string;
  pairingSecret: string;
  accessCode?: string;
}

export interface EncodeP2PPairingUriInput {
  serverPublicKey: Uint8Array | string;
  pairingSecret: string;
  accessCode?: string;
}

function modP(value: bigint): bigint {
  const result = value % ED25519_P;
  return result >= 0n ? result : result + ED25519_P;
}

function modPow(base: bigint, exp: bigint, modulus: bigint): bigint {
  let result = 1n;
  let current = modP(base);
  let remaining = exp;
  while (remaining > 0n) {
    if ((remaining & 1n) === 1n) {
      result = (result * current) % modulus;
    }
    current = (current * current) % modulus;
    remaining >>= 1n;
  }
  return result;
}

function addExtendedPoints(
  p1: ExtendedPoint,
  p2: ExtendedPoint,
): ExtendedPoint {
  const [x1, y1, z1, t1] = p1;
  const [x2, y2, z2, t2] = p2;
  const a = modP((y1 - x1) * (y2 - x2));
  const b = modP((y1 + x1) * (y2 + x2));
  const c = modP(t1 * ED25519_2D * t2);
  const d = modP(z1 * 2n * z2);
  const e = modP(b - a);
  const f = modP(d - c);
  const g = modP(d + c);
  const h = modP(b + a);
  return [modP(e * f), modP(g * h), modP(f * g), modP(e * h)];
}

function scalarMultiplyExtended(
  point: ExtendedPoint,
  scalar: bigint,
): ExtendedPoint {
  let result: ExtendedPoint = [0n, 1n, 1n, 0n];
  let addend: ExtendedPoint = point;
  let k = scalar;
  while (k > 0n) {
    if ((k & 1n) === 1n) {
      result = addExtendedPoints(result, addend);
    }
    addend = addExtendedPoints(addend, addend);
    k >>= 1n;
  }
  return result;
}

function isIdentityPoint(point: ExtendedPoint): boolean {
  const [x, y, z] = point;
  return x === 0n && y === z;
}

function encodeBytesBase64Url(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.byteLength; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out +=
      B64URL_ALPHABET[(n >>> 18) & 63]! +
      B64URL_ALPHABET[(n >>> 12) & 63]! +
      B64URL_ALPHABET[(n >>> 6) & 63]! +
      B64URL_ALPHABET[n & 63]!;
  }
  const rem = bytes.byteLength - i;
  if (rem === 1) {
    const n = bytes[i]! << 16;
    out +=
      B64URL_ALPHABET[(n >>> 18) & 63]! + B64URL_ALPHABET[(n >>> 12) & 63]!;
  } else if (rem === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out +=
      B64URL_ALPHABET[(n >>> 18) & 63]! +
      B64URL_ALPHABET[(n >>> 12) & 63]! +
      B64URL_ALPHABET[(n >>> 6) & 63]!;
  }
  return out;
}

function decode32BytesBase64Url(encoded: string): Uint8Array | null {
  if (!CANONICAL_B64URL_32B_RE.test(encoded)) {
    return null;
  }
  const out = new Uint8Array(32);
  let outOffset = 0;
  for (let i = 0; i < 40; i += 4) {
    const c0 = B64URL_DECODE_TABLE[encoded.charCodeAt(i)] ?? -1;
    const c1 = B64URL_DECODE_TABLE[encoded.charCodeAt(i + 1)] ?? -1;
    const c2 = B64URL_DECODE_TABLE[encoded.charCodeAt(i + 2)] ?? -1;
    const c3 = B64URL_DECODE_TABLE[encoded.charCodeAt(i + 3)] ?? -1;
    if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) return null;
    const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    out[outOffset] = (n >>> 16) & 0xff;
    out[outOffset + 1] = (n >>> 8) & 0xff;
    out[outOffset + 2] = n & 0xff;
    outOffset += 3;
  }
  const t0 = B64URL_DECODE_TABLE[encoded.charCodeAt(40)] ?? -1;
  const t1 = B64URL_DECODE_TABLE[encoded.charCodeAt(41)] ?? -1;
  const t2 = B64URL_DECODE_TABLE[encoded.charCodeAt(42)] ?? -1;
  if (t0 < 0 || t1 < 0 || t2 < 0) return null;
  if ((t2 & 0x03) !== 0) return null;
  const tail = (t0 << 12) | (t1 << 6) | t2;
  out[30] = (tail >>> 10) & 0xff;
  out[31] = (tail >>> 2) & 0xff;
  if (encodeBytesBase64Url(out) !== encoded) {
    return null;
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

export function isValidEd25519PublicKey(publicKey: Uint8Array): boolean {
  if (publicKey.byteLength !== 32) {
    return false;
  }
  const signBit = (publicKey[31]! & 0x80) !== 0;
  let y = 0n;
  for (let i = 31; i >= 0; i -= 1) {
    const byte = i === 31 ? publicKey[i]! & 0x7f : publicKey[i]!;
    y = (y << 8n) | BigInt(byte);
  }
  if (y >= ED25519_P) {
    return false;
  }

  const y2 = modP(y * y);
  const u = modP(y2 - 1n);
  const v = modP(ED25519_D * y2 + 1n);
  const v2 = modP(v * v);
  const v3 = modP(v2 * v);
  const v7 = modP(v3 * v3 * v);
  let x = modP(
    u * v3 * modPow(modP(u * v7), ED25519_P_MINUS_5_DIV_8, ED25519_P),
  );

  const check = modP(v * x * x - u);
  if (check !== 0n) {
    const checkNeg = modP(v * x * x + u);
    if (checkNeg !== 0n) {
      return false;
    }
    x = modP(x * ED25519_SQRT_M1);
    if (modP(v * x * x - u) !== 0n) {
      return false;
    }
  }

  if (x === 0n && signBit) {
    return false;
  }
  if (((x & 1n) === 1n) !== signBit) {
    x = modP(ED25519_P - x);
  }

  const point: ExtendedPoint = [x, y, 1n, modP(x * y)];
  if (isIdentityPoint(point)) {
    return false;
  }
  const orderCheck = scalarMultiplyExtended(point, ED25519_L);
  return isIdentityPoint(orderCheck);
}

export function decodeP2PPublicKeyBase64Url(encoded: string): Uint8Array {
  const decoded = decode32BytesBase64Url(encoded);
  if (decoded === null) {
    throw new Error("Invalid canonical base64url Ed25519 public key");
  }
  if (!isValidEd25519PublicKey(decoded)) {
    throw new Error("Invalid Ed25519 public key point");
  }
  return decoded;
}

export function encodeP2PPublicKeyBase64Url(publicKey: Uint8Array): string {
  if (!isValidEd25519PublicKey(publicKey)) {
    throw new Error("Invalid Ed25519 public key point");
  }
  return encodeBytesBase64Url(publicKey);
}

export function isValidP2PPublicKeyB64Url(encoded: string): boolean {
  try {
    decodeP2PPublicKeyBase64Url(encoded);
    return true;
  } catch {
    return false;
  }
}

export function isP2PPairingUri(input: string): boolean {
  return input.trim().toLowerCase().startsWith(`${PAIRING_URI_SCHEME}://`);
}

export function encodeP2PPairingUri(input: EncodeP2PPairingUriInput): string {
  const serverPublicKeyB64Url =
    typeof input.serverPublicKey === "string"
      ? encodeP2PPublicKeyBase64Url(
          decodeP2PPublicKeyBase64Url(input.serverPublicKey),
        )
      : encodeP2PPublicKeyBase64Url(input.serverPublicKey);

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

export function decodeP2PPairingUri(rawUri: string): P2PPairingUriPayload {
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

  const serverPublicKey = decodeP2PPublicKeyBase64Url(authority);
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
    serverPublicKeyHex: bytesToHex(serverPublicKey),
    pairingSecret,
    ...(accessCode === undefined ? {} : { accessCode }),
  };
}

export function tryDecodeP2PPairingUri(
  rawUri: string,
): P2PPairingUriPayload | null {
  try {
    return decodeP2PPairingUri(rawUri);
  } catch {
    return null;
  }
}

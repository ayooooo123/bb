import { createPrivateKey, createPublicKey, randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  hardenExistingSecureFile,
  isUnreadableError,
  writeSecureJsonFile,
} from "./secure-file.js";

export const P2P_KEYPAIR_FILENAME = "holepunch-p2p-keypair.json";
const KEYPAIR_VERSION = 1;
const MAX_P2P_KEYPAIR_FILE_BYTES = 16 * 1024;
const ED25519_PKCS8_PREFIX = Buffer.from(
  "302e020100300506032b657004220420",
  "hex",
);

interface P2PKeypairFile {
  v: number;
  seedB64: string;
  publicKeyB64: string;
}

export interface P2PKeypair {
  seed: Uint8Array;
  publicKey: Uint8Array;
  secretKey: Uint8Array;
  publicKeyB64: string;
  publicKeyB64Url: string;
  publicKeyHex: string;
}

export function deriveEd25519KeypairFromSeed(seed: Uint8Array): P2PKeypair {
  if (seed.byteLength !== 32) {
    throw new Error(
      `Expected 32-byte Ed25519 seed, received ${seed.byteLength} bytes`,
    );
  }
  const seedBuf = Buffer.from(seed);
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seedBuf]),
    format: "der",
    type: "pkcs8",
  });
  const spki = createPublicKey(privateKey).export({
    format: "der",
    type: "spki",
  });
  const publicKey = Uint8Array.from(spki.subarray(-32));
  const secretKey = Uint8Array.from(Buffer.concat([seedBuf, publicKey]));
  const pubBuf = Buffer.from(publicKey);
  return {
    seed: Uint8Array.from(seedBuf),
    publicKey,
    secretKey,
    publicKeyB64: pubBuf.toString("base64"),
    publicKeyB64Url: pubBuf.toString("base64url"),
    publicKeyHex: pubBuf.toString("hex"),
  };
}

function parseKeypairFile(raw: unknown): P2PKeypair | null {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const candidate = raw as Partial<P2PKeypairFile>;
  if (
    candidate.v !== KEYPAIR_VERSION ||
    typeof candidate.seedB64 !== "string"
  ) {
    return null;
  }
  const seed = Uint8Array.from(Buffer.from(candidate.seedB64, "base64"));
  if (seed.byteLength !== 32) {
    return null;
  }
  return deriveEd25519KeypairFromSeed(seed);
}

export function writeNewP2PKeypair(
  dataDir: string,
  filename: string = P2P_KEYPAIR_FILENAME,
): P2PKeypair {
  const seed = Uint8Array.from(randomBytes(32));
  const keypair = deriveEd25519KeypairFromSeed(seed);
  const payload: P2PKeypairFile = {
    v: KEYPAIR_VERSION,
    seedB64: Buffer.from(seed).toString("base64"),
    publicKeyB64: keypair.publicKeyB64,
  };
  writeSecureJsonFile(join(dataDir, filename), payload);
  return keypair;
}

export function loadOrCreateP2PKeypair(
  dataDir: string,
  filename: string = P2P_KEYPAIR_FILENAME,
): P2PKeypair {
  const filePath = join(dataDir, filename);
  if (existsSync(filePath)) {
    try {
      if (statSync(filePath).size > MAX_P2P_KEYPAIR_FILE_BYTES) {
        throw new Error(`P2P keypair file at ${filePath} exceeds size limit`);
      }
      const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
      hardenExistingSecureFile(filePath);
      const keypair = parseKeypairFile(parsed);
      if (keypair !== null) {
        return keypair;
      }
      throw new Error(`Invalid P2P keypair file format at ${filePath}`);
    } catch (error) {
      if (isUnreadableError(error)) {
        throw new Error(
          `Cannot read P2P keypair at ${filePath}; refusing to regenerate so paired devices remain valid`,
          { cause: error },
        );
      }
      throw error;
    }
  }
  return writeNewP2PKeypair(dataDir, filename);
}

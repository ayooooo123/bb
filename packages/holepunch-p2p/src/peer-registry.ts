import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { encodePublicKeyBase64Url } from "./pairing-uri.js";
import {
  hardenExistingSecureFile,
  isUnreadableError,
  writeSecureJsonFile,
} from "./secure-file.js";

export const PEER_REGISTRY_FILENAME = "holepunch-p2p-peers.json";
export const DEFAULT_PAIRING_TOKEN_TTL_MS = 10 * 60 * 1000;
const REGISTRY_VERSION = 1;
const MAX_REGISTRY_FILE_BYTES = 512 * 1024;
const HEX_32B_RE = /^[0-9a-f]{64}$/u;

export interface PairedDeviceRecord {
  deviceId: string;
  name: string;
  peerPublicKeyHex: string;
  peerPublicKeyB64Url: string;
  pairedAt: number;
  revokedAt: number | null;
}

export interface PairingTokenRecord {
  tokenId: string;
  secret: string;
  createdAt: number;
  expiresAt: number;
  defaultDeviceName: string;
  accessCode?: string;
}

export type RedeemPairingTokenResult =
  | { ok: true; device: PairedDeviceRecord }
  | {
      ok: false;
      code: "invalid_token" | "token_expired" | "invalid_peer_key";
      error: string;
    };

export interface PeerRegistryOptions {
  dataDir: string;
  filename?: string;
  now?: () => number;
  onChange?: () => void;
  onRevoke?: (device: PairedDeviceRecord) => void;
}

interface PersistedPeerRegistryFile {
  v: number;
  devices: PairedDeviceRecord[];
}

function cloneDevice(device: PairedDeviceRecord): PairedDeviceRecord {
  return { ...device };
}

function parseDeviceRecord(raw: unknown): PairedDeviceRecord | null {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const candidate = raw as Partial<PairedDeviceRecord>;
  if (
    typeof candidate.deviceId !== "string" ||
    candidate.deviceId.length === 0 ||
    typeof candidate.name !== "string" ||
    typeof candidate.peerPublicKeyHex !== "string" ||
    !HEX_32B_RE.test(candidate.peerPublicKeyHex) ||
    typeof candidate.pairedAt !== "number" ||
    !Number.isFinite(candidate.pairedAt) ||
    (candidate.revokedAt !== null &&
      (typeof candidate.revokedAt !== "number" ||
        !Number.isFinite(candidate.revokedAt)))
  ) {
    return null;
  }
  const pubBytes = Uint8Array.from(
    Buffer.from(candidate.peerPublicKeyHex, "hex"),
  );
  const peerPublicKeyB64Url = encodePublicKeyBase64Url(pubBytes);
  return {
    deviceId: candidate.deviceId,
    name: candidate.name,
    peerPublicKeyHex: candidate.peerPublicKeyHex,
    peerPublicKeyB64Url,
    pairedAt: candidate.pairedAt,
    revokedAt: candidate.revokedAt,
  };
}

function secretsMatch(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, "utf8");
  const rightBuf = Buffer.from(right, "utf8");
  if (leftBuf.byteLength !== rightBuf.byteLength) {
    return false;
  }
  return timingSafeEqual(leftBuf, rightBuf);
}

export class PeerRegistry {
  private readonly filePath: string;
  private readonly now: () => number;
  private readonly onChange: (() => void) | undefined;
  private readonly onRevoke: ((device: PairedDeviceRecord) => void) | undefined;
  private readonly devicesById = new Map<string, PairedDeviceRecord>();
  private readonly deviceIdByPublicKeyHex = new Map<string, string>();
  private readonly tokensById = new Map<string, PairingTokenRecord>();

  constructor(options: PeerRegistryOptions) {
    this.filePath = join(
      options.dataDir,
      options.filename ?? PEER_REGISTRY_FILENAME,
    );
    this.now = options.now ?? (() => Date.now());
    this.onChange = options.onChange;
    this.onRevoke = options.onRevoke;
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!existsSync(this.filePath)) {
      return;
    }
    try {
      if (statSync(this.filePath).size > MAX_REGISTRY_FILE_BYTES) {
        throw new Error(
          `Peer registry file at ${this.filePath} exceeds size limit`,
        );
      }
      const parsed = JSON.parse(
        readFileSync(this.filePath, "utf8"),
      ) as Partial<PersistedPeerRegistryFile>;
      hardenExistingSecureFile(this.filePath);
      if (parsed.v !== REGISTRY_VERSION || !Array.isArray(parsed.devices)) {
        throw new Error(`Invalid peer registry format at ${this.filePath}`);
      }
      for (const rawDevice of parsed.devices) {
        const device = parseDeviceRecord(rawDevice);
        if (device === null) {
          continue;
        }
        this.devicesById.set(device.deviceId, device);
        this.deviceIdByPublicKeyHex.set(
          device.peerPublicKeyHex,
          device.deviceId,
        );
      }
    } catch (error) {
      if (isUnreadableError(error)) {
        throw new Error(
          `Cannot read peer registry at ${this.filePath}; refusing to reset paired peers`,
          { cause: error },
        );
      }
      throw error;
    }
  }

  private persist(): void {
    const payload: PersistedPeerRegistryFile = {
      v: REGISTRY_VERSION,
      devices: Array.from(this.devicesById.values(), cloneDevice),
    };
    writeSecureJsonFile(this.filePath, payload);
  }

  createPairingToken(
    options: {
      ttlMs?: number;
      deviceName?: string;
      accessCode?: string;
    } = {},
  ): PairingTokenRecord {
    this.pruneExpiredTokens();
    const createdAt = this.now();
    const ttlMs = options.ttlMs ?? DEFAULT_PAIRING_TOKEN_TTL_MS;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new Error("Pairing token TTL must be a positive number");
    }
    const token: PairingTokenRecord = {
      tokenId: `pair_${randomBytes(8).toString("hex")}`,
      secret: randomBytes(32).toString("base64url"),
      createdAt,
      expiresAt: createdAt + ttlMs,
      defaultDeviceName: options.deviceName?.trim() || "Mobile device",
      ...(options.accessCode === undefined
        ? {}
        : { accessCode: options.accessCode }),
    };
    this.tokensById.set(token.tokenId, token);
    this.onChange?.();
    return { ...token };
  }

  pruneExpiredTokens(): number {
    const current = this.now();
    let removed = 0;
    for (const [tokenId, token] of this.tokensById.entries()) {
      if (token.expiresAt <= current) {
        this.tokensById.delete(tokenId);
        removed += 1;
      }
    }
    return removed;
  }

  hasActivePairingWindow(): boolean {
    return this.activePairingTokenCount() > 0;
  }

  activePairingTokenCount(): number {
    const current = this.now();
    let count = 0;
    for (const token of this.tokensById.values()) {
      if (token.expiresAt > current) {
        count += 1;
      }
    }
    return count;
  }

  getActiveDeviceByPublicKey(
    remotePublicKey: Uint8Array,
  ): PairedDeviceRecord | null {
    if (remotePublicKey.byteLength !== 32) {
      return null;
    }
    const hex = Buffer.from(remotePublicKey).toString("hex");
    const deviceId = this.deviceIdByPublicKeyHex.get(hex);
    if (deviceId === undefined) {
      return null;
    }
    const device = this.devicesById.get(deviceId);
    if (!device || device.revokedAt !== null) {
      return null;
    }
    return cloneDevice(device);
  }

  isPeerAllowed(remotePublicKey: Uint8Array): boolean {
    return this.getActiveDeviceByPublicKey(remotePublicKey) !== null;
  }

  redeemPairingToken(
    secret: string,
    remotePublicKey: Uint8Array,
    deviceName?: string,
  ): RedeemPairingTokenResult {
    if (remotePublicKey.byteLength !== 32) {
      return {
        ok: false,
        code: "invalid_peer_key",
        error: "Remote Noise public key must be 32 bytes",
      };
    }

    let matchedToken: PairingTokenRecord | null = null;
    for (const token of this.tokensById.values()) {
      if (secretsMatch(token.secret, secret)) {
        matchedToken = token;
      }
    }

    if (matchedToken === null) {
      return {
        ok: false,
        code: "invalid_token",
        error: "Pairing token is invalid or has already been used",
      };
    }

    this.tokensById.delete(matchedToken.tokenId);
    const current = this.now();
    if (matchedToken.expiresAt <= current) {
      this.onChange?.();
      return {
        ok: false,
        code: "token_expired",
        error: "Pairing token has expired",
      };
    }

    const peerPublicKeyHex = Buffer.from(remotePublicKey).toString("hex");
    const peerPublicKeyB64Url = encodePublicKeyBase64Url(remotePublicKey);
    const resolvedName =
      deviceName?.trim() || matchedToken.defaultDeviceName || "Mobile device";

    const existingId = this.deviceIdByPublicKeyHex.get(peerPublicKeyHex);
    let record: PairedDeviceRecord;
    if (existingId !== undefined) {
      const existing = this.devicesById.get(existingId);
      record = {
        deviceId: existingId,
        name:
          deviceName?.trim() ||
          existing?.name ||
          matchedToken.defaultDeviceName,
        peerPublicKeyHex,
        peerPublicKeyB64Url,
        pairedAt: current,
        revokedAt: null,
      };
    } else {
      record = {
        deviceId: `p2p_${randomBytes(8).toString("hex")}`,
        name: resolvedName,
        peerPublicKeyHex,
        peerPublicKeyB64Url,
        pairedAt: current,
        revokedAt: null,
      };
    }

    this.devicesById.set(record.deviceId, record);
    this.deviceIdByPublicKeyHex.set(peerPublicKeyHex, record.deviceId);
    this.persist();
    this.onChange?.();
    return { ok: true, device: cloneDevice(record) };
  }

  getDevice(deviceId: string): PairedDeviceRecord | null {
    const device = this.devicesById.get(deviceId);
    return device ? cloneDevice(device) : null;
  }

  listDevices(
    options: { includeRevoked?: boolean } = {},
  ): PairedDeviceRecord[] {
    const includeRevoked = options.includeRevoked ?? false;
    const out: PairedDeviceRecord[] = [];
    for (const device of this.devicesById.values()) {
      if (!includeRevoked && device.revokedAt !== null) {
        continue;
      }
      out.push(cloneDevice(device));
    }
    return out.sort((left, right) => right.pairedAt - left.pairedAt);
  }

  revokeDevice(deviceId: string): PairedDeviceRecord | null {
    const existing = this.devicesById.get(deviceId);
    if (!existing) {
      return null;
    }
    if (existing.revokedAt === null) {
      existing.revokedAt = this.now();
      this.persist();
      this.onRevoke?.(cloneDevice(existing));
      this.onChange?.();
    }
    return cloneDevice(existing);
  }
}

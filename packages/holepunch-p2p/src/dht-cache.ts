import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const DHT_NODES_CACHE_FILENAME = "holepunch-p2p-dht-nodes.json";
export const MAX_CACHED_DHT_NODES = 64;
export const MAX_DHT_CACHE_FILE_BYTES = 32 * 1024;

export interface DhtNodeAddress {
  host: string;
  port: number;
}

interface CachedDhtNodesFile {
  v: number;
  nodes: DhtNodeAddress[];
}

function isValidNodeAddress(entry: unknown): entry is DhtNodeAddress {
  if (typeof entry !== "object" || entry === null) {
    return false;
  }
  const candidate = entry as { host?: unknown; port?: unknown };
  return (
    typeof candidate.host === "string" &&
    candidate.host.length > 0 &&
    candidate.host.length <= 128 &&
    typeof candidate.port === "number" &&
    Number.isInteger(candidate.port) &&
    candidate.port > 0 &&
    candidate.port <= 65_535
  );
}

export function sanitizeDhtNodes(nodes: readonly unknown[]): DhtNodeAddress[] {
  const seen = new Set<string>();
  const out: DhtNodeAddress[] = [];
  for (const entry of nodes) {
    if (!isValidNodeAddress(entry)) {
      continue;
    }
    const key = `${entry.host}:${entry.port}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push({ host: entry.host, port: entry.port });
    if (out.length >= MAX_CACHED_DHT_NODES) {
      break;
    }
  }
  return out;
}

export async function readCachedDhtNodes(
  dataDir: string,
  filename: string = DHT_NODES_CACHE_FILENAME,
): Promise<DhtNodeAddress[]> {
  try {
    const raw = await readFile(join(dataDir, filename), "utf8");
    if (Buffer.byteLength(raw, "utf8") > MAX_DHT_CACHE_FILE_BYTES) {
      return [];
    }
    const parsed = JSON.parse(raw) as Partial<CachedDhtNodesFile>;
    if (parsed.v !== 1 || !Array.isArray(parsed.nodes)) {
      return [];
    }
    return sanitizeDhtNodes(parsed.nodes);
  } catch {
    return [];
  }
}

export async function writeCachedDhtNodes(
  dataDir: string,
  nodes: readonly DhtNodeAddress[],
  filename: string = DHT_NODES_CACHE_FILENAME,
): Promise<void> {
  const sanitized = sanitizeDhtNodes(nodes);
  if (sanitized.length === 0) {
    return;
  }
  const target = join(dataDir, filename);
  const temp = `${target}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  const payload: CachedDhtNodesFile = { v: 1, nodes: sanitized };
  const serialized = JSON.stringify(payload);
  if (Buffer.byteLength(serialized, "utf8") > MAX_DHT_CACHE_FILE_BYTES) {
    return;
  }
  try {
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(temp, serialized, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    await rename(temp, target);
  } catch {
    await rm(temp, { force: true }).catch(() => {});
  }
}

export function parseRelayThroughKey(
  raw: string | undefined,
): Uint8Array | null {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return null;
  }
  if (/^[0-9a-fA-F]{64}$/u.test(trimmed)) {
    return Uint8Array.from(Buffer.from(trimmed, "hex"));
  }
  if (/^[A-Za-z0-9_-]{43}$/u.test(trimmed)) {
    const decoded = Buffer.from(trimmed, "base64url");
    if (
      decoded.byteLength === 32 &&
      decoded.toString("base64url") === trimmed
    ) {
      return Uint8Array.from(decoded);
    }
  }
  if (/^[A-Za-z0-9+/]{43}=?$/u.test(trimmed)) {
    const decoded = Buffer.from(trimmed, "base64");
    if (decoded.byteLength === 32) {
      return Uint8Array.from(decoded);
    }
  }
  return null;
}

import { decodeP2PPublicKeyBase64Url } from "./pairing-uri";

export const P2P_LOOPBACK_HOST = "127.0.0.1" as const;
export const P2P_LOCAL_PORT_MIN = 49_152;
export const P2P_LOCAL_PORT_MAX = 64_999;
const P2P_LOCAL_PORT_SPAN = P2P_LOCAL_PORT_MAX - P2P_LOCAL_PORT_MIN + 1;

export function deterministicP2PLocalPort(serverPublicKey: string): number {
  const trimmed = serverPublicKey.trim();
  if (trimmed.length === 0) {
    throw new Error("serverPublicKey must not be empty");
  }
  let hash = 0x811c9dc5;
  for (let i = 0; i < trimmed.length; i += 1) {
    hash ^= trimmed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35);
  hash ^= hash >>> 16;
  return P2P_LOCAL_PORT_MIN + ((hash >>> 0) % P2P_LOCAL_PORT_SPAN);
}

export function p2pLoopbackUrl(port: number): string {
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    throw new Error(`Invalid loopback port: ${port}`);
  }
  return `http://${P2P_LOOPBACK_HOST}:${port}`;
}

export function p2pPeerCookiePrefix(serverPublicKey: string): string {
  const keyBytes = decodeP2PPublicKeyBase64Url(serverPublicKey);
  let hex = "";
  for (let i = 0; i < 8; i += 1) {
    hex += keyBytes[i]!.toString(16).padStart(2, "0");
  }
  return `bb_p2p_${hex}_`;
}

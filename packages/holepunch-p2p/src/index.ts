/// <reference path="./types/hyperdht.d.ts" />
/// <reference path="./types/protomux.d.ts" />
export { readP2PStreamBufferedBytes } from "./buffered-bytes.js";
export {
  HolepunchP2PAuthError,
  HolepunchP2PClient,
  type HolepunchP2PClientOptions,
  type HolepunchP2PConnectResult,
} from "./client.js";
export {
  DHT_NODES_CACHE_FILENAME,
  MAX_CACHED_DHT_NODES,
  MAX_DHT_CACHE_FILE_BYTES,
  parseRelayThroughKey,
  readCachedDhtNodes,
  sanitizeDhtNodes,
  writeCachedDhtNodes,
  type DhtNodeAddress,
} from "./dht-cache.js";
export {
  deriveEd25519KeypairFromSeed,
  loadOrCreateP2PKeypair,
  P2P_KEYPAIR_FILENAME,
  writeNewP2PKeypair,
  type P2PKeypair,
} from "./keypair.js";
export {
  assertValidEd25519PublicKey,
  decodePairingUri,
  decodePublicKeyBase64Url,
  encodePairingUri,
  encodePublicKeyBase64Url,
  isValidEd25519PublicKey,
  PAIRING_URI_SCHEME,
  type EncodePairingUriInput,
  type PairingUriPayload,
} from "./pairing-uri.js";
export {
  DEFAULT_PAIRING_TOKEN_TTL_MS,
  PEER_REGISTRY_FILENAME,
  PeerRegistry,
  type PairedDeviceRecord,
  type PairingTokenRecord,
  type PeerRegistryOptions,
  type RedeemPairingTokenResult,
} from "./peer-registry.js";
export {
  assertLoopbackIpv4Host,
  createIsolatedProtomux,
  CTRL_PROTOCOL,
  LOOPBACK_IPV4_HOST,
  MAX_CTRL_BUFFERED_BYTES,
  MAX_CTRL_JSON_BYTES,
  MAX_PING_BYTES,
  MAX_RELAY_HINTS,
  MAX_TCP_FRAME_BYTES,
  PROTOCOL_VERSION,
  safeUintCodec,
  TCP_MUX_PROTOCOL,
  TCP_SEND_CHUNK_BYTES,
  wrapSafeCodec,
  type CtrlAuthRequest,
  type CtrlAuthResponse,
  type TcpDataFrame,
  type TcpResetFrame,
} from "./protocol.js";
export {
  HolepunchP2PServer,
  type CreatePairingOfferResult,
  type HolepunchP2PServerLogger,
  type HolepunchP2PServerOptions,
} from "./server.js";
export { TcpMultiplexer, type TcpMultiplexerOptions } from "./tcp-mux.js";

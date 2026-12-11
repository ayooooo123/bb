import { z } from "zod";

export const HOLEPUNCH_P2P_REALTIME_CHANNEL = "holepunch-p2p:status";

export const pairedDeviceSchema = z.object({
  deviceId: z.string().min(1),
  name: z.string(),
  peerPublicKeyHex: z.string().regex(/^[0-9a-f]{64}$/u),
  peerPublicKeyB64Url: z.string().min(1),
  pairedAt: z.number().finite(),
  revokedAt: z.number().finite().nullable(),
});

export type PairedDeviceInfo = z.infer<typeof pairedDeviceSchema>;

export const holepunchP2PStateSchema = z.enum([
  "starting",
  "running",
  "stopped",
  "error",
]);

export type HolepunchP2PState = z.infer<typeof holepunchP2PStateSchema>;

export const holepunchP2PStatusSchema = z.object({
  state: holepunchP2PStateSchema,
  publicKeyB64Url: z.string().nullable(),
  publicKeyHex: z.string().nullable(),
  target: z.string(),
  activeConnections: z.number().int().nonnegative(),
  activePairingTokens: z.number().int().nonnegative(),
  pairedDeviceCount: z.number().int().nonnegative(),
  devices: z.array(pairedDeviceSchema),
  error: z.string().nullable(),
});

export type HolepunchP2PStatus = z.infer<typeof holepunchP2PStatusSchema>;

export const pairRequestSchema = z.object({
  deviceName: z.string().trim().min(1).max(128).optional(),
  ttlSeconds: z.number().int().min(30).max(3600).optional(),
  accessCode: z.string().trim().min(1).max(128).optional(),
});

export type PairRequestInput = z.infer<typeof pairRequestSchema>;

export const pairingOfferSchema = z.object({
  tokenId: z.string().min(1),
  uri: z.string().min(1),
  expiresAt: z.number().finite(),
  accessCodeIncluded: z.boolean(),
});

export type PairingOfferInfo = z.infer<typeof pairingOfferSchema>;

export const listDevicesInputSchema = z.object({
  includeRevoked: z.boolean().optional(),
});

export type ListDevicesInput = z.infer<typeof listDevicesInputSchema>;

export const listDevicesOutputSchema = z.object({
  devices: z.array(pairedDeviceSchema),
});

export type ListDevicesOutput = z.infer<typeof listDevicesOutputSchema>;

export const revokeDeviceInputSchema = z.object({
  deviceId: z.string().trim().min(1),
});

export type RevokeDeviceInput = z.infer<typeof revokeDeviceInputSchema>;

export const revokeDeviceOutputSchema = z.object({
  device: pairedDeviceSchema,
  status: holepunchP2PStatusSchema,
});

export type RevokeDeviceOutput = z.infer<typeof revokeDeviceOutputSchema>;

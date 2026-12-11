import { z } from "zod";
import { defineRpcContract, type PluginRpcHandlers } from "@get-bb/plugin-sdk";
import {
  holepunchP2PStatusSchema,
  listDevicesInputSchema,
  listDevicesOutputSchema,
  pairingOfferSchema,
  pairRequestSchema,
  revokeDeviceInputSchema,
  revokeDeviceOutputSchema,
  type HolepunchP2PStatus,
  type ListDevicesInput,
  type ListDevicesOutput,
  type PairingOfferInfo,
  type PairRequestInput,
  type RevokeDeviceInput,
  type RevokeDeviceOutput,
} from "./types.js";

export const holepunchP2pRpcContract = defineRpcContract({
  status: { input: z.null(), output: holepunchP2PStatusSchema },
  pair: { input: pairRequestSchema, output: pairingOfferSchema },
  devices: { input: listDevicesInputSchema, output: listDevicesOutputSchema },
  revoke: { input: revokeDeviceInputSchema, output: revokeDeviceOutputSchema },
});

export interface HolepunchP2PControls {
  status(): Promise<HolepunchP2PStatus>;
  pair(input: PairRequestInput): Promise<PairingOfferInfo>;
  devices(input: ListDevicesInput): Promise<ListDevicesOutput>;
  revoke(input: RevokeDeviceInput): Promise<RevokeDeviceOutput>;
}

export function createRpcHandlers(
  controls: HolepunchP2PControls,
): PluginRpcHandlers<typeof holepunchP2pRpcContract> {
  return {
    status: () => controls.status(),
    pair: (input) => controls.pair(input),
    devices: (input) => controls.devices(input),
    revoke: (input) => controls.revoke(input),
  };
}

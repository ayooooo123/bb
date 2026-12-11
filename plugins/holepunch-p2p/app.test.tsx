// @vitest-environment jsdom
import { cleanup, fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { HolepunchP2PStatus, PairingOfferInfo } from "@/src/types";

const app = await loadPluginApp(() => import("./app"));

afterEach(() => {
  cleanup();
});

const SAMPLE_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const SAMPLE_HEX = "00".repeat(32);

function makeStatus(
  overrides: Partial<HolepunchP2PStatus> = {},
): HolepunchP2PStatus {
  return {
    state: "running",
    publicKeyB64Url: SAMPLE_KEY,
    publicKeyHex: SAMPLE_HEX,
    target: "http://127.0.0.1:38886",
    activeConnections: 1,
    activePairingTokens: 0,
    pairedDeviceCount: 1,
    devices: [
      {
        deviceId: "p2p_abc123",
        name: "Pixel Phone",
        peerPublicKeyHex: "11".repeat(32),
        peerPublicKeyB64Url: "ERERERERERERERERERERERERERERERERERERERERERE",
        pairedAt: 1_700_000_000_000,
        revokedAt: null,
      },
    ],
    error: null,
    ...overrides,
  };
}

describe("holepunch-p2p settings section", () => {
  it("renders status, server peer key, paired devices, pairing QR URI, and revoke action", async () => {
    const offer: PairingOfferInfo = {
      tokenId: "pair_001",
      uri: `bb-p2p://${SAMPLE_KEY}?p=secret_token_1234567890`,
      expiresAt: 1_700_000_600_000,
      accessCodeIncluded: false,
    };
    const revokeSpy = vi.fn(() => ({
      device: {
        ...makeStatus().devices[0]!,
        revokedAt: 1_700_000_100_000,
      },
      status: makeStatus({
        activeConnections: 0,
        pairedDeviceCount: 0,
        devices: [],
      }),
    }));

    const slot = renderSlot(
      app.settingsSections[0]!,
      {},
      {
        openUrl: () => true,
        rpc: {
          status: () => makeStatus(),
          pair: () => offer,
          revoke: revokeSpy,
        },
      },
    );

    await slot.findByText("Listening on Holepunch P2P");
    expect(slot.getByText(SAMPLE_KEY)).toBeTruthy();
    expect(slot.getByText("Pixel Phone")).toBeTruthy();

    fireEvent.click(slot.getByRole("button", { name: "Pair Phone" }));
    await slot.findByText(offer.uri);
    await slot.findByAltText("Holepunch P2P pairing QR code");

    fireEvent.click(slot.getByRole("button", { name: "Revoke" }));
    await slot.findByText(/No mobile devices paired yet/u);
    expect(revokeSpy).toHaveBeenCalledWith({ deviceId: "p2p_abc123" });
  });
});

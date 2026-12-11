import {
  cliCommand,
  defineCli,
  PluginCliError,
  type BbPluginApi,
  type PluginCliResult,
} from "@get-bb/plugin-sdk";
import type { z } from "zod";
import type { HolepunchP2PControls } from "./rpc.js";
import {
  listDevicesInputSchema,
  pairRequestSchema,
  revokeDeviceInputSchema,
  type HolepunchP2PStatus,
  type PairedDeviceInfo,
  type PairingOfferInfo,
} from "./types.js";

const DESCRIPTION = [
  "Reach this bb server directly over Holepunch HyperDHT + Noise + Protomux with zero cloud relays.",
  "",
  "`bb p2p status` prints the listener state, server public key, active connections, and target loopback address.",
  "`bb p2p pair` mints a single-use bb-p2p:// URI to pair a phone.",
  "`bb p2p devices` lists paired mobile devices.",
  "`bb p2p revoke <deviceId>` immediately disconnects a paired device and blocks future reconnects.",
].join("\n");

const JSON_OPTION = {
  type: "boolean",
  description: "Emit machine-readable JSON",
} as const;

function asJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function parseSharedInput<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const detail =
      issue === undefined
        ? parsed.error.message
        : issue.path.length > 0
          ? `${issue.path.join(".")}: ${issue.message}`
          : issue.message;
    throw new PluginCliError(`Invalid input (${detail})`, {
      code: "invalid_input",
    });
  }
  return parsed.data;
}

export function formatStatus(status: HolepunchP2PStatus): string {
  const lines = [`Holepunch P2P: ${status.state}`];
  if (status.publicKeyB64Url !== null) {
    lines.push(`  peer key: ${status.publicKeyB64Url}`);
  }
  lines.push(`  target: ${status.target}`);
  lines.push(`  active connections: ${status.activeConnections}`);
  lines.push(`  paired devices: ${status.pairedDeviceCount}`);
  if (status.activePairingTokens > 0) {
    lines.push(`  active pairing tokens: ${status.activePairingTokens}`);
  }
  if (status.error !== null) {
    lines.push(`  error: ${status.error}`);
  }
  return lines.join("\n");
}

export function formatDevices(devices: readonly PairedDeviceInfo[]): string {
  if (devices.length === 0) {
    return "No paired P2P devices.";
  }
  return devices
    .map((device) => {
      const state =
        device.revokedAt === null
          ? "active"
          : `revoked (${new Date(device.revokedAt).toISOString()})`;
      return `${device.deviceId}  ${device.name}  [${state}]  key=${device.peerPublicKeyB64Url.slice(0, 12)}…  paired=${new Date(device.pairedAt).toISOString()}`;
    })
    .join("\n");
}

export function formatPairingOffer(offer: PairingOfferInfo): string {
  const lines = [
    "One-time Holepunch P2P pairing URI:",
    `  ${offer.uri}`,
    `  expires: ${new Date(offer.expiresAt).toISOString()}`,
  ];
  if (offer.accessCodeIncluded) {
    lines.push("  includes bb direct sign-in access code");
  }
  return lines.join("\n");
}

async function attempt(
  work: () => Promise<PluginCliResult>,
): Promise<PluginCliResult> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof PluginCliError) {
      throw error;
    }
    throw new PluginCliError(
      error instanceof Error ? error.message : String(error),
      { code: "p2p_failed" },
    );
  }
}

export function registerHolepunchP2PCli(
  bb: Pick<BbPluginApi, "cli">,
  controls: HolepunchP2PControls,
): void {
  bb.cli.register(
    defineCli({
      name: "p2p",
      summary:
        "Manage direct Holepunch P2P remote access, phone pairing, and paired devices",
      description: DESCRIPTION,
      commands: {
        status: cliCommand({
          summary: "Show Holepunch P2P listener state and server peer key",
          options: { json: JSON_OPTION },
          run: (input) =>
            attempt(async () => {
              const status = await controls.status();
              return {
                exitCode: 0,
                stdout: input.options.json
                  ? asJson(status)
                  : `${formatStatus(status)}\n`,
              };
            }),
        }),
        pair: cliCommand({
          summary:
            "Create a one-time bb-p2p:// pairing URI for a mobile device",
          options: {
            name: {
              type: "string",
              description: "Default display name for the paired device",
            },
            ttl: {
              type: "integer",
              min: 30,
              max: 3600,
              description: "Pairing token lifetime in seconds (default 600)",
            },
            "access-code": {
              type: "string",
              description:
                "Optional bb direct access code to embed as ?c=<code>",
            },
            json: JSON_OPTION,
          },
          run: (input) =>
            attempt(async () => {
              const validated = parseSharedInput(pairRequestSchema, {
                ...(input.options.name === undefined
                  ? {}
                  : { deviceName: input.options.name }),
                ...(input.options.ttl === undefined
                  ? {}
                  : { ttlSeconds: input.options.ttl }),
                ...(input.options["access-code"] === undefined
                  ? {}
                  : { accessCode: input.options["access-code"] }),
              });
              const offer = await controls.pair(validated);
              return {
                exitCode: 0,
                stdout: input.options.json
                  ? asJson(offer)
                  : `${formatPairingOffer(offer)}\n`,
              };
            }),
        }),
        devices: cliCommand({
          summary: "List paired Holepunch P2P mobile devices",
          options: {
            all: {
              type: "boolean",
              description: "Include revoked devices",
            },
            json: JSON_OPTION,
          },
          run: (input) =>
            attempt(async () => {
              const validated = parseSharedInput(listDevicesInputSchema, {
                includeRevoked: input.options.all,
              });
              const result = await controls.devices(validated);
              return {
                exitCode: 0,
                stdout: input.options.json
                  ? asJson(result)
                  : `${formatDevices(result.devices)}\n`,
              };
            }),
        }),
        revoke: cliCommand({
          summary: "Revoke a paired device and disconnect its active session",
          positionals: [
            {
              name: "deviceId",
              description: "Paired device identifier from bb p2p devices",
              required: true,
            },
          ] as const,
          options: { json: JSON_OPTION },
          run: (input) =>
            attempt(async () => {
              const validated = parseSharedInput(revokeDeviceInputSchema, {
                deviceId: input.positionals.deviceId,
              });
              const result = await controls.revoke(validated);
              return {
                exitCode: 0,
                stdout: input.options.json
                  ? asJson(result)
                  : `Revoked ${result.device.deviceId} (${result.device.name}). Active sessions were closed.\n`,
              };
            }),
        }),
      },
    }),
  );
}

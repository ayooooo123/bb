import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  decodePairingUri,
  deriveEd25519KeypairFromSeed,
  encodePairingUri,
  PeerRegistry,
  type CreatePairingOfferResult,
  type HolepunchP2PServerOptions,
  type PairedDeviceRecord,
} from "@bb/holepunch-p2p";
import {
  createFakePluginHost,
  type FakePluginHost,
} from "@get-bb/plugin-sdk/testing";
import {
  createHolepunchP2PPlugin,
  parseLoopbackTarget,
  type HolepunchP2PPluginOptions,
  type ManagedP2PTransport,
} from "./plugin.js";
import type {
  HolepunchP2PStatus,
  ListDevicesOutput,
  PairingOfferInfo,
  RevokeDeviceOutput,
} from "./types.js";

const BB_P2P_INGRESS_URL_SYMBOL = Symbol.for("bb.holepunchP2p.ingressBaseUrl");

class FakeManagedTransport implements ManagedP2PTransport {
  readonly keypair = deriveEd25519KeypairFromSeed(
    Uint8Array.from(randomBytes(32)),
  );
  readonly registry: PeerRegistry;
  readonly options: HolepunchP2PServerOptions;
  isListening = false;
  activeConnectionCount = 0;
  startCount = 0;
  stopCount = 0;
  startHook: (() => Promise<void>) | null = null;

  constructor(options: HolepunchP2PServerOptions) {
    this.options = options;
    this.registry = new PeerRegistry({
      dataDir: options.dataDir,
      ...(options.now === undefined ? {} : { now: options.now }),
      onChange: () => options.onStateChange?.(),
    });
  }

  get publicKeyB64Url(): string {
    return this.keypair.publicKeyB64Url;
  }

  get publicKeyHex(): string {
    return this.keypair.publicKeyHex;
  }

  async start(): Promise<void> {
    this.startCount += 1;
    if (this.startHook !== null) {
      await this.startHook();
    }
    this.isListening = true;
    this.options.onStateChange?.();
  }

  async stop(): Promise<void> {
    this.stopCount += 1;
    this.isListening = false;
    this.activeConnectionCount = 0;
    this.options.onStateChange?.();
  }

  createPairingOffer(options?: {
    ttlMs?: number;
    deviceName?: string;
    accessCode?: string;
  }): CreatePairingOfferResult {
    const token = this.registry.createPairingToken(options);
    const uri = encodePairingUri({
      serverPublicKey: this.keypair.publicKey,
      pairingSecret: token.secret,
      ...(options?.accessCode === undefined
        ? {}
        : { accessCode: options.accessCode }),
    });
    return { token, uri };
  }

  listDevices(options?: { includeRevoked?: boolean }): PairedDeviceRecord[] {
    return this.registry.listDevices(options);
  }

  revokeDevice(deviceId: string): PairedDeviceRecord | null {
    return this.registry.revokeDevice(deviceId);
  }
}

const hosts: FakePluginHost[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  delete (globalThis as Record<symbol, unknown>)[BB_P2P_INGRESS_URL_SYMBOL];
  for (const host of hosts.splice(0)) {
    await host.harness.dispose();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function loadPlugin(
  overrides: Partial<HolepunchP2PPluginOptions> = {},
  options: { registerIngressUrl?: string | null } = {},
) {
  const dataDir = mkdtempSync(join(tmpdir(), "bb-plugin-holepunch-p2p-"));
  tempDirs.push(dataDir);
  let createdTransport: FakeManagedTransport | null = null;

  const ingressUrl =
    options.registerIngressUrl === undefined
      ? "http://127.0.0.1:41234"
      : options.registerIngressUrl;
  if (ingressUrl !== null) {
    (globalThis as Record<symbol, string>)[BB_P2P_INGRESS_URL_SYMBOL] =
      ingressUrl;
  }

  const host = createFakePluginHost({
    pluginId: "bb--holepunch-p2p",
    loopbackBaseUrl: "http://127.0.0.1:38886",
  });
  hosts.push(host);

  const plugin = createHolepunchP2PPlugin({
    dataDir,
    createTransport: (opts) => {
      createdTransport = new FakeManagedTransport(opts);
      return createdTransport;
    },
    ...overrides,
  });
  await plugin(host.bb);
  const service = host.harness.runService("p2p-transport");
  if (overrides.autoStart !== false && ingressUrl !== null) {
    await expect.poll(() => createdTransport?.isListening === true).toBe(true);
  }

  return {
    host,
    service,
    get transport(): FakeManagedTransport {
      if (createdTransport === null) {
        throw new Error("transport was not created");
      }
      return createdTransport;
    },
  };
}

describe("holepunch-p2p plugin RPC, target guards & lifecycle", () => {
  it("targets registered dedicated P2P ingress port, pairs via URI, lists devices, revokes, and shuts down cleanly", async () => {
    const { host, service, transport } = await loadPlugin();
    expect(transport.options.targetHost).toBe("127.0.0.1");
    expect(transport.options.targetPort).toBe(41234);

    const initialStatus = (await host.harness.callRpc(
      "status",
      null,
    )) as HolepunchP2PStatus;
    expect(initialStatus).toMatchObject({
      state: "running",
      publicKeyB64Url: transport.publicKeyB64Url,
      target: "http://127.0.0.1:41234",
      pairedDeviceCount: 0,
      error: null,
    });

    const offer = (await host.harness.callRpc("pair", {
      deviceName: "Pixel 5a",
      ttlSeconds: 300,
      accessCode: "PAIR-999",
    })) as PairingOfferInfo;
    expect(offer.accessCodeIncluded).toBe(true);
    const parsed = decodePairingUri(offer.uri);
    expect(parsed.serverPublicKeyB64Url).toBe(transport.publicKeyB64Url);
    expect(parsed.accessCode).toBe("PAIR-999");

    const peerKey = deriveEd25519KeypairFromSeed(
      Uint8Array.from(randomBytes(32)),
    );
    const redeemed = transport.registry.redeemPairingToken(
      parsed.pairingSecret,
      peerKey.publicKey,
    );
    expect(redeemed.ok).toBe(true);
    if (!redeemed.ok) {
      throw new Error("expected redemption");
    }

    const devicesResult = (await host.harness.callRpc("devices", {
      includeRevoked: false,
    })) as ListDevicesOutput;
    expect(devicesResult.devices).toHaveLength(1);
    expect(devicesResult.devices[0]?.name).toBe("Pixel 5a");

    const revokeResult = (await host.harness.callRpc("revoke", {
      deviceId: redeemed.device.deviceId,
    })) as RevokeDeviceOutput;
    expect(revokeResult.device.revokedAt).not.toBeNull();
    expect(revokeResult.status.pairedDeviceCount).toBe(0);

    await expect(
      host.harness.callRpc("revoke", { deviceId: "p2p_missing" }),
    ).rejects.toThrow(/was not found/u);

    service.controller.abort();
    await service.done;
    expect(transport.stopCount).toBeGreaterThanOrEqual(1);
    expect(transport.isListening).toBe(false);
  });

  it("enforces literal 127.0.0.1 target URLs and transitions to error state on startup failure (never stuck starting)", async () => {
    expect(parseLoopbackTarget("http://127.0.0.1:41234")).toEqual({
      host: "127.0.0.1",
      port: 41234,
    });
    expect(() => parseLoopbackTarget("http://localhost:41234")).toThrow(
      /127\.0\.0\.1/u,
    );
    expect(() => parseLoopbackTarget("http://0.0.0.0:41234")).toThrow(
      /127\.0\.0\.1/u,
    );
    expect(() => parseLoopbackTarget("https://127.0.0.1:41234")).toThrow(
      /protocol/u,
    );

    const { host } = await loadPlugin(
      { autoStart: true },
      { registerIngressUrl: null },
    );
    await expect
      .poll(async () => {
        const status = (await host.harness.callRpc(
          "status",
          null,
        )) as HolepunchP2PStatus;
        return status.state;
      })
      .toBe("error");
    const errStatus = (await host.harness.callRpc(
      "status",
      null,
    )) as HolepunchP2PStatus;
    expect(errStatus.error).toMatch(/Dedicated P2P ingress/u);
  });

  it("handles concurrent disposal during startup cleanly without leaking an active transport", async () => {
    let releaseStart!: () => void;
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    let created: FakeManagedTransport | null = null;

    const dataDir = mkdtempSync(join(tmpdir(), "bb-plugin-holepunch-race-"));
    tempDirs.push(dataDir);
    (globalThis as Record<symbol, string>)[BB_P2P_INGRESS_URL_SYMBOL] =
      "http://127.0.0.1:41235";

    const host = createFakePluginHost({
      pluginId: "bb--holepunch-p2p",
      loopbackBaseUrl: "http://127.0.0.1:38886",
    });
    hosts.push(host);

    const plugin = createHolepunchP2PPlugin({
      dataDir,
      createTransport: (opts) => {
        created = new FakeManagedTransport(opts);
        created.startHook = () => startGate;
        return created;
      },
    });
    await plugin(host.bb);
    const service = host.harness.runService("p2p-transport");
    await expect.poll(() => created?.startCount === 1).toBe(true);

    const disposePromise = host.harness.dispose();
    await expect.poll(() => created?.stopCount).toBeGreaterThanOrEqual(1);
    releaseStart();
    service.controller.abort();
    await Promise.all([disposePromise, service.done]);

    expect(created!.isListening).toBe(false);
    expect(created!.stopCount).toBeGreaterThanOrEqual(1);
  });

  it("aborts in-flight startup immediately when the background service signal aborts", async () => {
    const neverResolvingStart = new Promise<void>(() => {});
    let created: FakeManagedTransport | null = null;

    const dataDir = mkdtempSync(join(tmpdir(), "bb-plugin-holepunch-abort-"));
    tempDirs.push(dataDir);
    (globalThis as Record<symbol, string>)[BB_P2P_INGRESS_URL_SYMBOL] =
      "http://127.0.0.1:41236";

    const host = createFakePluginHost({
      pluginId: "bb--holepunch-p2p",
      loopbackBaseUrl: "http://127.0.0.1:38886",
    });
    hosts.push(host);

    const plugin = createHolepunchP2PPlugin({
      dataDir,
      createTransport: (opts) => {
        created = new FakeManagedTransport(opts);
        created.startHook = () => neverResolvingStart;
        return created;
      },
    });
    await plugin(host.bb);
    const service = host.harness.runService("p2p-transport");
    await expect.poll(() => created?.startCount === 1).toBe(true);

    service.controller.abort();
    await service.done;

    expect(created!.isListening).toBe(false);
    expect(created!.stopCount).toBeGreaterThanOrEqual(1);
  });
});

describe("bb p2p CLI", () => {
  it("supports status, pair, devices, and revoke commands in text and JSON formats and shares RPC validation", async () => {
    const { host, transport } = await loadPlugin();

    const statusText = await host.harness.runCli(["status"]);
    expect(statusText.exitCode).toBe(0);
    expect(statusText.stdout).toContain("Holepunch P2P: running");
    expect(statusText.stdout).toContain(transport.publicKeyB64Url);

    const statusJson = await host.harness.runCli(["status", "--json"]);
    expect(statusJson.exitCode).toBe(0);
    expect(JSON.parse(statusJson.stdout)).toMatchObject({
      state: "running",
      publicKeyB64Url: transport.publicKeyB64Url,
    });

    const invalidNameRes = await host.harness.runCli(["pair", "--name", "   "]);
    expect(invalidNameRes.exitCode).not.toBe(0);
    expect(transport.registry.activePairingTokenCount()).toBe(0);

    const invalidCodeRes = await host.harness.runCli([
      "pair",
      "--access-code",
      "   ",
    ]);
    expect(invalidCodeRes.exitCode).not.toBe(0);
    expect(transport.registry.activePairingTokenCount()).toBe(0);

    const pairJson = await host.harness.runCli([
      "pair",
      "--name",
      "CLI Phone",
      "--ttl",
      "120",
      "--json",
    ]);
    expect(pairJson.exitCode).toBe(0);
    const offer = JSON.parse(pairJson.stdout) as PairingOfferInfo;
    const decoded = decodePairingUri(offer.uri);

    const peerKey = deriveEd25519KeypairFromSeed(
      Uint8Array.from(randomBytes(32)),
    );
    const redeemed = transport.registry.redeemPairingToken(
      decoded.pairingSecret,
      peerKey.publicKey,
    );
    expect(redeemed.ok).toBe(true);
    if (!redeemed.ok) {
      throw new Error("expected redemption");
    }

    const devicesText = await host.harness.runCli(["devices"]);
    expect(devicesText.exitCode).toBe(0);
    expect(devicesText.stdout).toContain(redeemed.device.deviceId);
    expect(devicesText.stdout).toContain("CLI Phone");

    const revokeText = await host.harness.runCli([
      "revoke",
      redeemed.device.deviceId,
    ]);
    expect(revokeText.exitCode).toBe(0);
    expect(revokeText.stdout).toContain(`Revoked ${redeemed.device.deviceId}`);

    const emptyDevices = await host.harness.runCli(["devices"]);
    expect(emptyDevices.stdout).toContain("No paired P2P devices.");

    const allDevices = await host.harness.runCli([
      "devices",
      "--all",
      "--json",
    ]);
    expect(
      (JSON.parse(allDevices.stdout) as ListDevicesOutput).devices,
    ).toHaveLength(1);
  });
});

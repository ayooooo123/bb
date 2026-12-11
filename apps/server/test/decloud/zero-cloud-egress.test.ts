import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net, { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { loadServerConfig } from "@bb/config/server";
import {
  getPluginMarketplace,
  setPluginMarketplaceEnabled,
  upsertPluginMarketplace,
} from "@bb/db";
import { createMigratedConnection } from "@bb/db/testing";
import { CURATED_PLUGIN_MARKETPLACE_NAME } from "@bb/server-contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMobileAppReleaseService } from "../../src/services/install/mobile-app-releases.js";
import { createPluginCatalogService } from "../../src/services/plugin-catalog/plugin-catalog-service.js";
import { BUILTIN_PLUGINS } from "../../src/services/plugins/builtin-registry.js";
import { createAppVersionService } from "../../src/services/system/app-version.js";
import { createTelemetryService } from "../../src/services/system/telemetry.js";
import { testLogger } from "../helpers/test-app.js";

const MAX_LOOPBACK_REDIRECTS = 5;

function normalizeHostString(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) {
    return "";
  }
  if (trimmed.startsWith("[")) {
    const closeBracket = trimmed.indexOf("]");
    if (closeBracket > 1) {
      return trimmed.slice(1, closeBracket);
    }
    return trimmed;
  }
  if (isIP(trimmed) !== 0) {
    return trimmed;
  }
  const firstColon = trimmed.indexOf(":");
  const lastColon = trimmed.lastIndexOf(":");
  if (firstColon !== -1 && firstColon === lastColon) {
    return trimmed.slice(0, firstColon);
  }
  return trimmed;
}

interface HostOptionsLike {
  host?: unknown;
  hostname?: unknown;
  servername?: unknown;
}

function extractHostnames(target: unknown): string[] {
  if (!target) {
    return [];
  }
  if (typeof target === "string") {
    try {
      return [normalizeHostString(new URL(target).hostname)];
    } catch {
      return [normalizeHostString(target)];
    }
  }
  if (target instanceof URL) {
    return [normalizeHostString(target.hostname)];
  }
  if (Array.isArray(target)) {
    return extractHostnames(target[0]);
  }
  if (typeof target !== "object") {
    return [];
  }
  const options = target as HostOptionsLike;
  const hosts: string[] = [];
  if (
    typeof options.hostname === "string" &&
    options.hostname.trim().length > 0
  ) {
    hosts.push(normalizeHostString(options.hostname));
  }
  if (typeof options.host === "string" && options.host.trim().length > 0) {
    hosts.push(normalizeHostString(options.host));
  }
  if (
    typeof options.servername === "string" &&
    options.servername.trim().length > 0
  ) {
    hosts.push(normalizeHostString(options.servername));
  }
  return [...new Set(hosts)];
}

function isLoopbackHost(hostname: string): boolean {
  if (!hostname) {
    return true;
  }
  const normalized = normalizeHostString(hostname);
  if (
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "::ffff:127.0.0.1" ||
    normalized === "::ffff:7f00:1"
  ) {
    return true;
  }
  return isIP(normalized) === 4 && normalized.startsWith("127.");
}

function isRedirectStatus(status: number): boolean {
  return (
    status === 301 ||
    status === 302 ||
    status === 303 ||
    status === 307 ||
    status === 308
  );
}

interface CloudEgressTripwire {
  blockedAttempts: string[];
  restore: () => void;
}

function installCloudEgressTripwire(): CloudEgressTripwire {
  const blockedAttempts: string[] = [];
  const origFetch = globalThis.fetch;
  const origHttpRequest = http.request;
  const origHttpsRequest = https.request;
  const origHttpGet = http.get;
  const origHttpsGet = https.get;
  const origHttpAgentCreateConnection = http.Agent.prototype.createConnection;
  const origHttpsAgentCreateConnection = https.Agent.prototype.createConnection;
  const origTlsConnect = tls.connect;
  const origSocketConnect = net.Socket.prototype.connect;

  const checkTarget = (label: string, target: unknown): void => {
    for (const hostname of extractHostnames(target)) {
      if (!isLoopbackHost(hostname)) {
        const entry = `${label}:${hostname}`;
        blockedAttempts.push(entry);
        throw new Error(
          `Cloud egress tripwire blocked non-loopback request (${entry})`,
        );
      }
    }
  };

  const setProp = (obj: object, prop: string, value: unknown): void => {
    Object.defineProperty(obj, prop, {
      configurable: true,
      writable: true,
      value,
    });
  };

  setProp(
    globalThis,
    "fetch",
    async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      let currentUrl = input instanceof Request ? input.url : String(input);
      checkTarget("fetch", currentUrl);
      const requestedRedirect =
        init?.redirect ??
        (input instanceof Request ? input.redirect : "follow");
      const effectiveRedirect: RequestRedirect =
        requestedRedirect === "error" ? "error" : "manual";

      let response = await origFetch(input, {
        ...init,
        redirect: effectiveRedirect,
      });
      if (response.url) {
        checkTarget("fetch-response", response.url);
      }

      let hops = 0;
      while (isRedirectStatus(response.status)) {
        const location = response.headers.get("location");
        if (!location) {
          break;
        }
        const resolvedRedirect = new URL(location, currentUrl);
        checkTarget("fetch-redirect", resolvedRedirect);
        if (requestedRedirect === "manual") {
          return response;
        }
        hops += 1;
        if (hops > MAX_LOOPBACK_REDIRECTS) {
          throw new Error("Too many loopback redirects");
        }
        currentUrl = resolvedRedirect.toString();
        response = await origFetch(currentUrl, { ...init, redirect: "manual" });
        if (response.url) {
          checkTarget("fetch-response", response.url);
        }
      }
      return response;
    },
  );

  const wrapNodeRequest = (
    targetObj: typeof http | typeof https,
    prop: "request" | "get",
    label: string,
    origFn: typeof http.request,
  ): void => {
    setProp(
      targetObj,
      prop,
      (
        first: string | URL | http.RequestOptions,
        second?: http.RequestOptions | ((res: http.IncomingMessage) => void),
        third?: (res: http.IncomingMessage) => void,
      ): http.ClientRequest => {
        checkTarget(label, first);
        if (second !== undefined && typeof second !== "function") {
          checkTarget(label, second);
        }
        if (typeof first === "string" || first instanceof URL) {
          if (typeof second === "function") {
            return origFn(first, second);
          }
          return origFn(first, second ?? {}, third);
        }
        return origFn(first, typeof second === "function" ? second : third);
      },
    );
  };

  wrapNodeRequest(http, "request", "http.request", origHttpRequest);
  wrapNodeRequest(http, "get", "http.get", origHttpGet);
  wrapNodeRequest(https, "request", "https.request", origHttpsRequest);
  wrapNodeRequest(https, "get", "https.get", origHttpsGet);

  setProp(
    http.Agent.prototype,
    "createConnection",
    function wrappedHttpAgentCreateConnection(
      this: http.Agent,
      options: unknown,
      callback?: unknown,
    ) {
      checkTarget("http.Agent.createConnection", options);
      return (
        origHttpAgentCreateConnection as (
          this: http.Agent,
          opts: unknown,
          cb?: unknown,
        ) => unknown
      ).call(this, options, callback);
    },
  );

  setProp(
    https.Agent.prototype,
    "createConnection",
    function wrappedHttpsAgentCreateConnection(
      this: https.Agent,
      options: unknown,
      callback?: unknown,
    ) {
      checkTarget("https.Agent.createConnection", options);
      return (
        origHttpsAgentCreateConnection as (
          this: https.Agent,
          opts: unknown,
          cb?: unknown,
        ) => unknown
      ).call(this, options, callback);
    },
  );

  setProp(
    tls,
    "connect",
    function wrappedTlsConnect(
      this: unknown,
      ...connectArgs: unknown[]
    ): tls.TLSSocket {
      const [first, second] = connectArgs;
      if (typeof first === "number") {
        if (typeof second === "string") {
          checkTarget("tls.connect", second);
        } else if (typeof second === "object" && second !== null) {
          checkTarget("tls.connect", second);
        }
      } else {
        checkTarget("tls.connect", first);
      }
      return (origTlsConnect as (...args: unknown[]) => tls.TLSSocket).apply(
        this,
        connectArgs,
      );
    },
  );

  setProp(
    net.Socket.prototype,
    "connect",
    function wrappedSocketConnect(
      this: net.Socket,
      ...connectArgs: unknown[]
    ): net.Socket {
      const [first, second] = connectArgs;
      if (typeof first === "number") {
        if (typeof second === "string") {
          checkTarget("net.Socket.connect", second);
        }
      } else if (typeof first === "object" && first !== null) {
        checkTarget("net.Socket.connect", first);
      }
      return (
        origSocketConnect as (
          this: net.Socket,
          ...args: unknown[]
        ) => net.Socket
      ).apply(this, connectArgs);
    },
  );

  return {
    blockedAttempts,
    restore() {
      setProp(globalThis, "fetch", origFetch);
      setProp(http, "request", origHttpRequest);
      setProp(http, "get", origHttpGet);
      setProp(https, "request", origHttpsRequest);
      setProp(https, "get", origHttpsGet);
      setProp(
        http.Agent.prototype,
        "createConnection",
        origHttpAgentCreateConnection,
      );
      setProp(
        https.Agent.prototype,
        "createConnection",
        origHttpsAgentCreateConnection,
      );
      setProp(tls, "connect", origTlsConnect);
      setProp(net.Socket.prototype, "connect", origSocketConnect);
    },
  };
}

describe("zero-cloud egress defaults", () => {
  let dataDir: string;
  let tripwire: CloudEgressTripwire;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "bb-zero-cloud-egress-"));
    tripwire = installCloudEgressTripwire();
  });

  afterEach(async () => {
    tripwire.restore();
    await rm(dataDir, { recursive: true, force: true });
  });

  it("blocks outbound cloud hosts across fetch, node http/https, and real marketplace HTTPS transport", async () => {
    await expect(
      fetch("https://getbb.app/api/telemetry/v1/batch"),
    ).rejects.toThrow("Cloud egress tripwire blocked non-loopback request");
    await expect(fetch("https://us.i.posthog.com/capture")).rejects.toThrow(
      "Cloud egress tripwire blocked non-loopback request",
    );
    expect(() => http.request({ hostname: "exp.host", path: "/" })).toThrow(
      "Cloud egress tripwire blocked non-loopback request",
    );
    expect(() =>
      tls.connect({ host: "exp.host", port: 443, servername: "exp.host" }),
    ).toThrow("Cloud egress tripwire blocked non-loopback request");

    const optedInVersion = createAppVersionService({
      installKind: "npm",
      sourceCommit: null,
      config: { appVersion: "0.52.0", isDevelopment: false },
      env: { BB_ALLOW_UPSTREAM_VERSION_CHECK: "1" },
      logger: testLogger,
    });
    const versionResponse = await optedInVersion.getSystemVersion({
      forceRefresh: true,
    });
    expect(versionResponse.latestVersion).toBeNull();

    const optedInMobileReleases = createMobileAppReleaseService({
      BB_ALLOW_UPSTREAM_MOBILE_RELEASES: "1",
    });
    expect(await optedInMobileReleases()).toEqual({ android: null });

    const db = createMigratedConnection();
    try {
      const catalog = createPluginCatalogService({
        db,
        appVersion: "0.52.0",
        marketplaceUrl: "https://getbb.app/marketplace/v2/marketplace.json",
        dataDir,
        plugins: {
          installOfficialPlugin: async () => {
            throw new Error("unexpected official plugin install");
          },
          installCatalogPlugin: async () => {
            throw new Error("unexpected catalog plugin install");
          },
          resolveCatalogNpmSource: async () => ({
            outcome: "unavailable",
            detail: "disabled in decloud test",
          }),
        },
      });
      const refreshResults = await catalog.refreshMarketplaces({
        name: CURATED_PLUGIN_MARKETPLACE_NAME,
      });
      expect(refreshResults[0]?.ok).toBe(false);
      expect(refreshResults[0]?.error).toContain(
        "Cloud egress tripwire blocked non-loopback request",
      );
      catalog.stopPeriodicRefresh();
    } finally {
      db.$client.close();
    }

    expect(tripwire.blockedAttempts).toContain("fetch:getbb.app");
    expect(tripwire.blockedAttempts).toContain("fetch:us.i.posthog.com");
    expect(tripwire.blockedAttempts).toContain("http.request:exp.host");
    expect(tripwire.blockedAttempts).toContain("tls.connect:exp.host");
    expect(tripwire.blockedAttempts).toContain("fetch:registry.npmjs.org");
    expect(tripwire.blockedAttempts).toContain("fetch:github.com");
    expect(
      tripwire.blockedAttempts.some(
        (attempt) =>
          attempt === "https.Agent.createConnection:getbb.app" ||
          attempt === "tls.connect:getbb.app" ||
          attempt === "net.Socket.connect:getbb.app",
      ),
    ).toBe(true);
  });

  it("keeps server defaults, telemetry, version check, mobile releases, marketplace, and builtin plugins free of cloud egress", async () => {
    const serverConfig = loadServerConfig({
      env: {
        BB_DATA_DIR: dataDir,
        BB_HOST_DAEMON_PORT: "5555",
        BB_SERVER_PORT: "4444",
        NODE_ENV: "production",
      },
    });

    expect(serverConfig.BB_TELEMETRY).toBe(false);
    expect(serverConfig.BB_TELEMETRY_URL).toBe("");
    expect(serverConfig.BB_MARKETPLACE_URL).toBe("");

    const telemetry = await createTelemetryService({
      url: serverConfig.BB_TELEMETRY_URL,
      appInstall: { kind: "npm" },
      appSurface: "web",
      appVersion: "0.52.0",
      dataDir,
      enabled: serverConfig.BB_TELEMETRY,
      telemetryEnabled: true,
      logger: testLogger,
    });
    expect(telemetry.isEnabled()).toBe(false);
    telemetry.capture({ name: "app_started" });
    telemetry.count({
      name: "thread_created",
      provider: "codex",
      isChildThread: false,
    });
    await telemetry.flush();
    await telemetry.stop();

    const appVersion = createAppVersionService({
      installKind: "npm",
      sourceCommit: null,
      config: { appVersion: "0.52.0", isDevelopment: false },
      env: {},
      logger: testLogger,
    });
    const versionResponse = await appVersion.getSystemVersion({
      forceRefresh: true,
    });
    expect(versionResponse.latestVersion).toBeNull();
    expect(versionResponse.updateAvailable).toBe(false);

    const mobileReleases = createMobileAppReleaseService({});
    expect(await mobileReleases()).toEqual({ android: null });

    const db = createMigratedConnection();
    try {
      const catalog = createPluginCatalogService({
        db,
        appVersion: "0.52.0",
        marketplaceUrl: serverConfig.BB_MARKETPLACE_URL,
        dataDir,
        plugins: {
          installOfficialPlugin: async () => {
            throw new Error("unexpected official plugin install");
          },
          installCatalogPlugin: async () => {
            throw new Error("unexpected catalog plugin install");
          },
          resolveCatalogNpmSource: async () => ({
            outcome: "unavailable",
            detail: "disabled in decloud test",
          }),
        },
      });
      await catalog.refreshMarketplaces();
      catalog.stopPeriodicRefresh();
    } finally {
      db.$client.close();
    }

    for (const pluginName of ["bb-account", "bb-ai", "connect"]) {
      const entry = BUILTIN_PLUGINS.find(
        (plugin) => plugin.name === pluginName,
      );
      expect(entry?.defaultEnabled).toBe(false);
    }

    expect(tripwire.blockedAttempts).toEqual([]);
  });

  it("excludes pre-existing curated marketplace rows on upgraded DBs with zero scheduled refreshes, zero egress, and no leaked screenshot URLs", async () => {
    const db = createMigratedConnection();
    const prePopulatedManifest = {
      schemaVersion: 2,
      name: CURATED_PLUGIN_MARKETPLACE_NAME,
      displayName: "BB Community",
      plugins: [
        {
          id: "upstream-demo",
          displayName: "Upstream Demo",
          description: "Pre-existing curated listing from an upstream DB.",
          icon: "Zap",
          screenshots: ["./screenshots/upstream-demo/demo.png"],
          author: { name: "Upstream", github: "upstream" },
          source: {
            git: {
              url: "https://github.com/example/upstream-demo.git",
              ref: "v1.0.0",
            },
          },
        },
      ],
    };

    upsertPluginMarketplace(db, {
      name: CURATED_PLUGIN_MARKETPLACE_NAME,
      sourceKind: "https",
      manifestUrl: "https://getbb.app/marketplace/v2/marketplace.json",
      sourceGitRef: null,
      sourceGitSubdirectory: null,
      sourceGitCommit: null,
      manifestJson: JSON.stringify(prePopulatedManifest),
      statsJson: JSON.stringify({ "upstream-demo": 999 }),
      etag: null,
      lastModified: null,
      lastSuccessfulRefreshAt: null,
      lastAttemptedRefreshAt: null,
      lastError: null,
    });

    const optedInCatalog = createPluginCatalogService({
      db,
      appVersion: "0.52.0",
      marketplaceUrl: "https://getbb.app/marketplace/v2/marketplace.json",
      dataDir,
      plugins: {
        installOfficialPlugin: async () => {
          throw new Error("unexpected official plugin install");
        },
        installCatalogPlugin: async () => {
          throw new Error("unexpected catalog plugin install");
        },
        resolveCatalogNpmSource: async () => ({
          outcome: "unavailable",
          detail: "disabled in decloud test",
        }),
      },
    });
    const optedInResults = await optedInCatalog.search("upstream-demo");
    expect(optedInResults).toHaveLength(1);
    expect(optedInResults[0]).toMatchObject({
      entryId: "upstream-demo",
      marketplace: CURATED_PLUGIN_MARKETPLACE_NAME,
      screenshots: [
        "https://getbb.app/marketplace/v2/screenshots/upstream-demo/demo.png",
      ],
    });
    optedInCatalog.stopPeriodicRefresh();

    const catalog = createPluginCatalogService({
      db,
      appVersion: "0.52.0",
      marketplaceUrl: "",
      dataDir,
      plugins: {
        installOfficialPlugin: async () => {
          throw new Error("unexpected official plugin install");
        },
        installCatalogPlugin: async () => {
          throw new Error("unexpected catalog plugin install");
        },
        resolveCatalogNpmSource: async () => ({
          outcome: "unavailable",
          detail: "disabled in decloud test",
        }),
      },
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      catalog.startPeriodicRefresh();
      await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1_000);
      expect(vi.getTimerCount()).toBe(0);

      const refreshResults = await catalog.refreshMarketplaces();
      expect(refreshResults.map((result) => result.name)).toEqual([
        "bb-official",
      ]);
      await expect(
        catalog.refreshMarketplaces({ name: CURATED_PLUGIN_MARKETPLACE_NAME }),
      ).rejects.toThrow(
        `marketplace "${CURATED_PLUGIN_MARKETPLACE_NAME}" is disabled`,
      );

      expect(
        catalog
          .listMarketplaces()
          .some((row) => row.name === CURATED_PLUGIN_MARKETPLACE_NAME),
      ).toBe(false);

      const searchResults = await catalog.search("");
      expect(
        searchResults.some((entry) => entry.entryId === "upstream-demo"),
      ).toBe(false);
      expect(
        searchResults.some(
          (entry) => entry.marketplace === CURATED_PLUGIN_MARKETPLACE_NAME,
        ),
      ).toBe(false);
      expect(
        searchResults
          .flatMap((entry) => entry.screenshots)
          .filter((url) => /getbb\.app/iu.test(url)),
      ).toEqual([]);
      expect(
        searchResults
          .map((entry) => entry.iconUrl ?? "")
          .filter((url) => /getbb\.app/iu.test(url)),
      ).toEqual([]);

      expect(
        await catalog.icon(CURATED_PLUGIN_MARKETPLACE_NAME, "upstream-demo"),
      ).toBeUndefined();
      expect(
        await catalog.screenshot(
          CURATED_PLUGIN_MARKETPLACE_NAME,
          "upstream-demo",
          0,
        ),
      ).toBeUndefined();

      expect(
        getPluginMarketplace(db, CURATED_PLUGIN_MARKETPLACE_NAME),
      ).toBeDefined();
      expect(tripwire.blockedAttempts).toEqual([]);
    } finally {
      catalog.stopPeriodicRefresh();
      vi.useRealTimers();
      db.$client.close();
    }
  });

  it("refreshes a stale custom marketplace only once when re-enabled while periodic refresh is active", async () => {
    const db = createMigratedConnection();
    const customManifest = {
      schemaVersion: 2,
      name: "acme-plugins",
      displayName: "Acme Plugins",
      plugins: [
        {
          id: "acme-widget",
          displayName: "Acme Widget",
          description: "Custom marketplace plugin.",
          icon: "Zap",
          author: { name: "Acme", github: "acme" },
          source: {
            git: {
              url: "https://github.com/example/acme-widget.git",
              ref: "v1.0.0",
            },
          },
        },
      ],
    };
    const staleAttemptAt = Date.now() - 4 * 60 * 60 * 1_000;
    upsertPluginMarketplace(db, {
      name: "acme-plugins",
      sourceKind: "https",
      manifestUrl: "https://acme.test/marketplace.json",
      sourceGitRef: null,
      sourceGitSubdirectory: null,
      sourceGitCommit: null,
      manifestJson: JSON.stringify(customManifest),
      statsJson: null,
      etag: null,
      lastModified: null,
      lastSuccessfulRefreshAt: staleAttemptAt,
      lastAttemptedRefreshAt: staleAttemptAt,
      lastError: null,
    });
    setPluginMarketplaceEnabled(db, "acme-plugins", false);

    let fetchCount = 0;
    const catalog = createPluginCatalogService({
      db,
      appVersion: "0.52.0",
      marketplaceUrl: "",
      dataDir,
      fetch: async () => {
        fetchCount += 1;
        return new Response(JSON.stringify(customManifest), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      plugins: {
        installOfficialPlugin: async () => {
          throw new Error("unexpected official plugin install");
        },
        installCatalogPlugin: async () => {
          throw new Error("unexpected catalog plugin install");
        },
        resolveCatalogNpmSource: async () => ({
          outcome: "unavailable",
          detail: "disabled in decloud test",
        }),
      },
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      catalog.startPeriodicRefresh();
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchCount).toBe(0);
      expect(vi.getTimerCount()).toBe(0);

      await catalog.setMarketplaceEnabled("acme-plugins", true);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetchCount).toBe(1);
      expect(vi.getTimerCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1_000);
      expect(fetchCount).toBe(2);
    } finally {
      catalog.stopPeriodicRefresh();
      vi.useRealTimers();
      db.$client.close();
    }
  });

  it("avoids duplicate refreshes on concurrent periodic overlap and preserves periodic scheduling when disabling another source mid-refresh", async () => {
    const db = createMigratedConnection();
    const makeManifest = (name: string, pluginId: string) => ({
      schemaVersion: 2,
      name,
      displayName: name,
      plugins: [
        {
          id: pluginId,
          displayName: pluginId,
          description: "Custom marketplace plugin.",
          icon: "Zap",
          author: { name: "Acme", github: "acme" },
          source: {
            git: {
              url: `https://github.com/example/${pluginId}.git`,
              ref: "v1.0.0",
            },
          },
        },
      ],
    });
    const acmeManifest = makeManifest("acme-plugins", "acme-widget");
    const betaManifest = makeManifest("beta-plugins", "beta-widget");
    const now = Date.now();
    upsertPluginMarketplace(db, {
      name: "acme-plugins",
      sourceKind: "https",
      manifestUrl: "https://acme.test/marketplace.json",
      sourceGitRef: null,
      sourceGitSubdirectory: null,
      sourceGitCommit: null,
      manifestJson: JSON.stringify(acmeManifest),
      statsJson: null,
      etag: null,
      lastModified: null,
      lastSuccessfulRefreshAt: now - 60 * 60 * 1_000,
      lastAttemptedRefreshAt: now - 60 * 60 * 1_000,
      lastError: null,
    });
    upsertPluginMarketplace(db, {
      name: "beta-plugins",
      sourceKind: "https",
      manifestUrl: "https://beta.test/marketplace.json",
      sourceGitRef: null,
      sourceGitSubdirectory: null,
      sourceGitCommit: null,
      manifestJson: JSON.stringify(betaManifest),
      statsJson: null,
      etag: null,
      lastModified: null,
      lastSuccessfulRefreshAt: now - 60 * 60 * 1_000,
      lastAttemptedRefreshAt: now - 60 * 60 * 1_000,
      lastError: null,
    });

    const fetchCounts = { acme: 0, beta: 0 };
    const acmeGate: {
      release: (() => void) | null;
      started: (() => void) | null;
    } = { release: null, started: null };
    const waitForAcmeFetchStart = () =>
      new Promise<void>((resolve) => {
        acmeGate.started = resolve;
      });
    const releaseAcmeFetch = () => {
      const release = acmeGate.release;
      acmeGate.release = null;
      release?.();
    };
    let holdNextAcmeFetch = false;

    const catalog = createPluginCatalogService({
      db,
      appVersion: "0.52.0",
      marketplaceUrl: "",
      dataDir,
      fetch: async (url) => {
        if (url.includes("acme.test")) {
          fetchCounts.acme += 1;
          if (holdNextAcmeFetch) {
            holdNextAcmeFetch = false;
            const started = acmeGate.started;
            acmeGate.started = null;
            started?.();
            await new Promise<void>((resolve) => {
              acmeGate.release = resolve;
            });
          }
          return new Response(JSON.stringify(acmeManifest), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        fetchCounts.beta += 1;
        return new Response(JSON.stringify(betaManifest), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      plugins: {
        installOfficialPlugin: async () => {
          throw new Error("unexpected official plugin install");
        },
        installCatalogPlugin: async () => {
          throw new Error("unexpected catalog plugin install");
        },
        resolveCatalogNpmSource: async () => ({
          outcome: "unavailable",
          detail: "disabled in decloud test",
        }),
      },
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      catalog.startPeriodicRefresh();
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchCounts).toEqual({ acme: 1, beta: 1 });
      expect(vi.getTimerCount()).toBe(1);

      holdNextAcmeFetch = true;
      const startedOverlap = waitForAcmeFetchStart();
      const manualOverlap = catalog.refreshMarketplaces({
        name: "acme-plugins",
      });
      await startedOverlap;
      expect(fetchCounts.acme).toBe(2);

      await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1_000);
      expect(fetchCounts.beta).toBe(2);
      expect(fetchCounts.acme).toBe(2);

      releaseAcmeFetch();
      await manualOverlap;
      expect(fetchCounts.acme).toBe(2);
      expect(vi.getTimerCount()).toBe(1);

      holdNextAcmeFetch = true;
      const startedDisableOverlap = waitForAcmeFetchStart();
      const manualDuringDisable = catalog.refreshMarketplaces({
        name: "acme-plugins",
      });
      await startedDisableOverlap;
      expect(fetchCounts.acme).toBe(3);

      await catalog.setMarketplaceEnabled("beta-plugins", false);
      expect(vi.getTimerCount()).toBe(0);

      releaseAcmeFetch();
      await manualDuringDisable;
      expect(vi.getTimerCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1_000);
      expect(fetchCounts.acme).toBe(4);
      expect(fetchCounts.beta).toBe(2);
    } finally {
      releaseAcmeFetch();
      catalog.stopPeriodicRefresh();
      vi.useRealTimers();
      db.$client.close();
    }
  });
});

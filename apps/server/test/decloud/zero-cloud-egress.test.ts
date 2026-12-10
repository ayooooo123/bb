import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadServerConfig } from "@bb/config/server";
import { createMigratedConnection } from "@bb/db/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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

function extractHostnames(
  target: string | URL | http.RequestOptions | undefined,
): string[] {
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
  const hosts: string[] = [];
  if (
    typeof target.hostname === "string" &&
    target.hostname.trim().length > 0
  ) {
    hosts.push(normalizeHostString(target.hostname));
  }
  if (typeof target.host === "string" && target.host.trim().length > 0) {
    hosts.push(normalizeHostString(target.host));
  }
  return hosts;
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

  const checkTarget = (
    label: string,
    target: string | URL | http.RequestOptions | undefined,
  ): void => {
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

  return {
    blockedAttempts,
    restore() {
      setProp(globalThis, "fetch", origFetch);
      setProp(http, "request", origHttpRequest);
      setProp(http, "get", origHttpGet);
      setProp(https, "request", origHttpsRequest);
      setProp(https, "get", origHttpsGet);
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

  it("blocks outbound cloud hosts as a positive control for the tripwire", async () => {
    await expect(
      fetch("https://getbb.app/api/telemetry/v1/batch"),
    ).rejects.toThrow("Cloud egress tripwire blocked non-loopback request");
    await expect(fetch("https://us.i.posthog.com/capture")).rejects.toThrow(
      "Cloud egress tripwire blocked non-loopback request",
    );
    await expect(
      fetch("https://registry.npmjs.org/bb-app/latest"),
    ).rejects.toThrow("Cloud egress tripwire blocked non-loopback request");
    await expect(
      fetch(
        "https://github.com/get-bb/bb/releases/download/android-testing/latest.json",
      ),
    ).rejects.toThrow("Cloud egress tripwire blocked non-loopback request");
    expect(() => http.request({ hostname: "exp.host", path: "/" })).toThrow(
      "Cloud egress tripwire blocked non-loopback request",
    );
    expect(() =>
      https.request({ hostname: "api.github.com", path: "/" }),
    ).toThrow("Cloud egress tripwire blocked non-loopback request");
    expect(tripwire.blockedAttempts).toEqual([
      "fetch:getbb.app",
      "fetch:us.i.posthog.com",
      "fetch:registry.npmjs.org",
      "fetch:github.com",
      "http.request:exp.host",
      "https.request:api.github.com",
    ]);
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
});

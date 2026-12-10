#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const ALLOWLIST_PATH = "config/bb-decloud-allowlist.json";
const ENV_VARS_PATH = "packages/config/src/env-vars.ts";
const BUILTIN_REGISTRY_PATH =
  "apps/server/src/services/plugins/builtin-registry.ts";
const MOBILE_APP_JSON_PATH = "apps/mobile/app.json";
const DESKTOP_UPDATE_PROVIDER_PATH =
  "apps/desktop/src/desktop-update-provider.ts";
const DESKTOP_AUTO_UPDATE_PATH = "apps/desktop/src/desktop-auto-update.ts";
const APP_VERSION_PATH = "apps/server/src/services/system/app-version.ts";
const MOBILE_RELEASES_PATH =
  "apps/server/src/services/install/mobile-app-releases.ts";

const ACTIVE_SCAN_ROOTS = [
  "apps/server/",
  "apps/desktop/",
  "apps/app/",
  "apps/mobile/",
  "apps/host-daemon/",
  "packages/config/",
  "packages/bb-app/",
  "packages/sdk/",
  "packages/connect-client/",
];

const EXCLUDED_PATH_RE =
  /\.(?:test|spec|stories)\.[cm]?[jt]sx?$|\.(?:md|mdx|ndjson|snap)$|(?:^|\/)(?:node_modules|dist|build|generated|bundled-types|test|tests|__tests__|__fixtures__|fixtures|__snapshots__|\.ladle|e2e|scripts)\//iu;

const CLOUD_URL_RE =
  /getbb\.app|vibecodethis\.site|us\.i\.posthog\.com|exp\.host|registry\.npmjs\.org\/bb-app|github\.com\/get-bb\/bb\/releases/giu;

const DISABLED_CLOUD_PLUGINS = ["bb-account", "bb-ai", "connect"];

const UNTOUCHED_CLOUD_APPS = [
  "apps/connect/",
  "apps/telemetry/",
  "apps/ai-gateway/",
  "apps/web/",
  "apps/demo-server/",
];

const FORK_OWNED_PREFIXES = [
  "packages/holepunch-p2p/",
  "plugins/holepunch-p2p/",
  "apps/mobile/modules/bb-holepunch-p2p/",
  "apps/mobile/src/lib/p2p/",
  "tests/decloud/",
  "apps/server/test/decloud/",
];

const FORK_OWNED_FILES = new Set([
  "config/bb-decloud-allowlist.json",
  "scripts/check-decloud.mjs",
]);

function normalizePath(filePath) {
  return filePath.split("\\").join("/");
}

function runGit(root, args) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

function tryGitRef(root, ref) {
  try {
    execFileSync("git", ["rev-parse", "--verify", "--quiet", ref], {
      cwd: root,
      stdio: ["ignore", "ignore", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

export function loadAllowlist(root) {
  const fullPath = path.join(root, ALLOWLIST_PATH);
  const parsed = JSON.parse(readFileSync(fullPath, "utf8"));
  if (
    !parsed ||
    !Array.isArray(parsed.entries) ||
    !Array.isArray(parsed.patchSurfaceAllowlist)
  ) {
    throw new Error(`Invalid allowlist schema in ${ALLOWLIST_PATH}`);
  }
  const byFile = new Map();
  for (const entry of parsed.entries) {
    if (
      typeof entry.file !== "string" ||
      typeof entry.pattern !== "string" ||
      typeof entry.count !== "number" ||
      !Number.isInteger(entry.count) ||
      entry.count <= 0 ||
      typeof entry.classification !== "string" ||
      typeof entry.reason !== "string" ||
      entry.reason.trim().length === 0
    ) {
      throw new Error(
        `Invalid allowlist entry in ${ALLOWLIST_PATH}: ${JSON.stringify(entry)}`,
      );
    }
    const key = normalizePath(entry.file);
    if (byFile.has(key)) {
      throw new Error(
        `Duplicate allowlist entry for ${key} in ${ALLOWLIST_PATH}`,
      );
    }
    byFile.set(key, {
      ...entry,
      file: key,
      regex: new RegExp(entry.pattern, "i"),
    });
  }
  const patchSurfaceAllowlist = new Set(
    parsed.patchSurfaceAllowlist.map((file) => normalizePath(file)),
  );
  return { byFile, patchSurfaceAllowlist };
}

export function parseBuiltinPlugins(root) {
  const source = readFileSync(path.join(root, BUILTIN_REGISTRY_PATH), "utf8");
  const match = source.match(
    /export\s+const\s+BUILTIN_PLUGINS\s*=\s*\[([\s\S]*?)\]\.map/u,
  );
  if (!match) {
    throw new Error(
      `Could not parse BUILTIN_PLUGINS in ${BUILTIN_REGISTRY_PATH}`,
    );
  }
  const plugins = new Map();
  const blockRe =
    /\{\s*name:\s*"([^"]+)",\s*pluginId:\s*"([^"]+)",\s*defaultEnabled:\s*([^,\s}]+)/gu;
  for (const entry of match[1].matchAll(blockRe)) {
    plugins.set(entry[1], {
      name: entry[1],
      pluginId: entry[2],
      defaultEnabledExpr: entry[3],
    });
  }
  return plugins;
}

function checkDefaultInvariants(root, builtinPlugins, errors) {
  const envVarsSource = readFileSync(path.join(root, ENV_VARS_PATH), "utf8");
  if (
    !/export\s+const\s+DEFAULT_BB_TELEMETRY\s*=\s*false\s*;/u.test(
      envVarsSource,
    )
  ) {
    errors.push(
      `${ENV_VARS_PATH} [decloud-default] Expected DEFAULT_BB_TELEMETRY = false.`,
    );
  }
  if (
    !/export\s+const\s+DEFAULT_BB_TELEMETRY_URL\s*=\s*""\s*;/u.test(
      envVarsSource,
    )
  ) {
    errors.push(
      `${ENV_VARS_PATH} [decloud-default] Expected DEFAULT_BB_TELEMETRY_URL = "".`,
    );
  }
  if (
    !/export\s+const\s+DEFAULT_BB_MARKETPLACE_URL\s*=\s*""\s*;/u.test(
      envVarsSource,
    )
  ) {
    errors.push(
      `${ENV_VARS_PATH} [decloud-default] Expected DEFAULT_BB_MARKETPLACE_URL = "".`,
    );
  }

  for (const pluginName of DISABLED_CLOUD_PLUGINS) {
    const entry = builtinPlugins.get(pluginName);
    if (!entry) {
      errors.push(
        `${BUILTIN_REGISTRY_PATH} [decloud-default] Missing expected plugin entry "${pluginName}".`,
      );
      continue;
    }
    if (entry.defaultEnabledExpr !== "false") {
      errors.push(
        `${BUILTIN_REGISTRY_PATH} [decloud-default] Expected "${pluginName}" to have defaultEnabled: false, got ${entry.defaultEnabledExpr}.`,
      );
    }
  }

  const providerSource = readFileSync(
    path.join(root, DESKTOP_UPDATE_PROVIDER_PATH),
    "utf8",
  );
  if (!/BB_ALLOW_UPSTREAM_AUTO_UPDATE/u.test(providerSource)) {
    errors.push(
      `${DESKTOP_UPDATE_PROVIDER_PATH} [decloud-default] Expected BB_ALLOW_UPSTREAM_AUTO_UPDATE opt-in guard.`,
    );
  }
  const autoUpdateSource = readFileSync(
    path.join(root, DESKTOP_AUTO_UPDATE_PATH),
    "utf8",
  );
  if (!/isUpstreamDesktopAutoUpdateAllowed/u.test(autoUpdateSource)) {
    errors.push(
      `${DESKTOP_AUTO_UPDATE_PATH} [decloud-default] Expected isUpstreamDesktopAutoUpdateAllowed opt-in guard.`,
    );
  }

  const appVersionSource = readFileSync(
    path.join(root, APP_VERSION_PATH),
    "utf8",
  );
  if (!/BB_ALLOW_UPSTREAM_VERSION_CHECK/u.test(appVersionSource)) {
    errors.push(
      `${APP_VERSION_PATH} [decloud-default] Expected BB_ALLOW_UPSTREAM_VERSION_CHECK opt-in guard.`,
    );
  }

  const mobileReleasesSource = readFileSync(
    path.join(root, MOBILE_RELEASES_PATH),
    "utf8",
  );
  if (!/BB_ALLOW_UPSTREAM_MOBILE_RELEASES/u.test(mobileReleasesSource)) {
    errors.push(
      `${MOBILE_RELEASES_PATH} [decloud-default] Expected BB_ALLOW_UPSTREAM_MOBILE_RELEASES opt-in guard.`,
    );
  }

  const mobileAppJson = JSON.parse(
    readFileSync(path.join(root, MOBILE_APP_JSON_PATH), "utf8"),
  );
  const expo = mobileAppJson?.expo ?? {};
  if (expo.owner !== undefined) {
    errors.push(
      `${MOBILE_APP_JSON_PATH} [decloud-mobile] Expected expo.owner to be removed, found ${JSON.stringify(expo.owner)}.`,
    );
  }
  if (expo.extra?.eas?.projectId !== undefined) {
    errors.push(
      `${MOBILE_APP_JSON_PATH} [decloud-mobile] Expected expo.extra.eas.projectId to be removed.`,
    );
  }
  const associatedDomains = Array.isArray(expo.ios?.associatedDomains)
    ? expo.ios.associatedDomains
    : [];
  if (associatedDomains.some((domain) => /getbb\.app/iu.test(String(domain)))) {
    errors.push(
      `${MOBILE_APP_JSON_PATH} [decloud-mobile] Found forbidden getbb.app entry in expo.ios.associatedDomains.`,
    );
  }
  const intentFiltersText = JSON.stringify(expo.android?.intentFilters ?? []);
  if (/getbb\.app/iu.test(intentFiltersText)) {
    errors.push(
      `${MOBILE_APP_JSON_PATH} [decloud-mobile] Found forbidden getbb.app entry in expo.android.intentFilters.`,
    );
  }
  const buildPropsPlugin = Array.isArray(expo.plugins)
    ? expo.plugins.find(
        (plugin) =>
          Array.isArray(plugin) && plugin[0] === "expo-build-properties",
      )
    : undefined;
  if (buildPropsPlugin?.[1]?.android?.usesCleartextTraffic !== true) {
    errors.push(
      `${MOBILE_APP_JSON_PATH} [decloud-mobile] Expected expo-build-properties android.usesCleartextTraffic to remain true for local Direct Mode.`,
    );
  }
}

function listCandidateFiles(root, defaultEnabledPlugins) {
  const raw = runGit(root, [
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
  ]);
  const files = [];
  for (const relRaw of raw.split("\0")) {
    if (!relRaw) continue;
    const rel = normalizePath(relRaw);
    if (EXCLUDED_PATH_RE.test(rel)) continue;
    const inActiveRoot = ACTIVE_SCAN_ROOTS.some((prefix) =>
      rel.startsWith(prefix),
    );
    if (inActiveRoot) {
      files.push(rel);
      continue;
    }
    if (rel.startsWith("plugins/")) {
      const pluginName = rel.split("/")[1];
      if (pluginName && defaultEnabledPlugins.has(pluginName)) {
        files.push(rel);
      }
    }
  }
  return files.sort();
}

function scanCloudUrls(root, defaultEnabledPlugins, allowlistByFile, errors) {
  const files = listCandidateFiles(root, defaultEnabledPlugins);
  const matchesByFile = new Map();

  for (const rel of files) {
    const fullPath = path.join(root, rel);
    if (!existsSync(fullPath)) continue;
    const text = readFileSync(fullPath, "utf8");
    const lines = text.split("\n");
    const hits = [];
    for (let i = 0; i < lines.length; i += 1) {
      for (const match of lines[i].matchAll(CLOUD_URL_RE)) {
        hits.push({ line: i + 1, text: match[0] });
      }
    }
    if (hits.length > 0) {
      matchesByFile.set(rel, hits);
    }
  }

  for (const [file, hits] of [...matchesByFile.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const allowed = allowlistByFile.get(file);
    if (!allowed) {
      for (const hit of hits) {
        errors.push(
          `${file}:${hit.line} [decloud-url] Unallowlisted cloud/proprietary endpoint literal ${JSON.stringify(hit.text)}.`,
        );
      }
      continue;
    }
    for (const hit of hits) {
      if (!allowed.regex.test(hit.text)) {
        errors.push(
          `${file}:${hit.line} [decloud-url] Endpoint literal ${JSON.stringify(hit.text)} does not match allowlist pattern /${allowed.pattern}/i.`,
        );
      }
    }
    if (hits.length !== allowed.count) {
      errors.push(
        `${file} [decloud-url] Count mismatch: found ${hits.length} hit(s), allowlist requires exactly ${allowed.count}.`,
      );
    }
  }

  for (const [file, allowed] of [...allowlistByFile.entries()].sort(
    ([a], [b]) => a.localeCompare(b),
  )) {
    if (!matchesByFile.has(file)) {
      errors.push(
        `${file} [decloud-url] Stale allowlist entry: expected ${allowed.count} hit(s), found 0. Remove it from ${ALLOWLIST_PATH}.`,
      );
    }
  }
}

function resolveDefaultBaseRef(root) {
  for (const candidate of ["upstream/main", "origin/main", "main"]) {
    if (tryGitRef(root, candidate)) {
      return candidate;
    }
  }
  return "HEAD";
}

function isForkOwned(rel) {
  return (
    FORK_OWNED_FILES.has(rel) ||
    FORK_OWNED_PREFIXES.some((prefix) => rel.startsWith(prefix))
  );
}

function collectChangedFiles(root, baseRef) {
  const changed = new Set();
  const committed = runGit(root, [
    "diff",
    "--name-only",
    "-z",
    `${baseRef}...HEAD`,
  ]);
  for (const entry of committed.split("\0")) {
    if (entry) changed.add(normalizePath(entry));
  }
  const workingTree = runGit(root, [
    "status",
    "--porcelain",
    "-z",
    "--untracked-files=all",
  ]);
  const tokens = workingTree.split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const status = token.slice(0, 2);
    const filePath = token.slice(3);
    if (filePath) changed.add(normalizePath(filePath));
    if (status.includes("R") || status.includes("C")) {
      i += 1;
      if (tokens[i]) changed.add(normalizePath(tokens[i]));
    }
  }
  return [...changed].sort();
}

function checkPatchSurface(root, baseRef, patchSurfaceAllowlist, errors) {
  const changedFiles = collectChangedFiles(root, baseRef);
  for (const rel of changedFiles) {
    if (UNTOUCHED_CLOUD_APPS.some((prefix) => rel.startsWith(prefix))) {
      errors.push(
        `${rel} [patch-surface] Upstream cloud app files must remain untouched to avoid merge conflicts.`,
      );
      continue;
    }
    if (isForkOwned(rel)) continue;
    if (!patchSurfaceAllowlist.has(rel)) {
      errors.push(
        `${rel} [patch-surface] Edited upstream file is outside patchSurfaceAllowlist in ${ALLOWLIST_PATH}.`,
      );
    }
  }
  return changedFiles.length;
}

export function main(argv = process.argv.slice(2), root = undefined) {
  const resolvedRoot =
    root ??
    process.env.BB_DECLOUD_ROOT ??
    fileURLToPath(new URL("..", import.meta.url));
  const shouldCheckPatchSurface = argv.includes("--check-patch-surface");
  const baseIndex = argv.indexOf("--base");
  const baseRef =
    baseIndex >= 0 && argv[baseIndex + 1]
      ? argv[baseIndex + 1]
      : resolveDefaultBaseRef(resolvedRoot);

  const errors = [];
  const { byFile, patchSurfaceAllowlist } = loadAllowlist(resolvedRoot);
  const builtinPlugins = parseBuiltinPlugins(resolvedRoot);
  const defaultEnabledPlugins = new Set(
    [...builtinPlugins.values()]
      .filter((plugin) => plugin.defaultEnabledExpr === "true")
      .map((plugin) => plugin.name),
  );

  checkDefaultInvariants(resolvedRoot, builtinPlugins, errors);
  scanCloudUrls(resolvedRoot, defaultEnabledPlugins, byFile, errors);

  let changedCount = 0;
  if (shouldCheckPatchSurface) {
    changedCount = checkPatchSurface(
      resolvedRoot,
      baseRef,
      patchSurfaceAllowlist,
      errors,
    );
  }

  if (errors.length > 0) {
    console.error(`Decloud check FAILED (${errors.length} issue(s)):`);
    for (const error of errors) {
      console.error(`  - ${error}`);
    }
    return 1;
  }

  const totalAllowed = [...byFile.values()].reduce(
    (sum, entry) => sum + entry.count,
    0,
  );
  const patchNote = shouldCheckPatchSurface
    ? `, patch surface verified (${changedCount} changed file(s) vs ${baseRef})`
    : "";
  console.log(
    `Decloud check OK — defaults verified, 0 unallowlisted cloud URLs (${totalAllowed} exact allowlisted reference(s) across ${byFile.size} file(s))${patchNote}.`,
  );
  return 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.exitCode = main();
}

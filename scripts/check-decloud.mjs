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
const PLUGIN_CATALOG_SERVICE_PATH =
  "apps/server/src/services/plugin-catalog/plugin-catalog-service.ts";
const PUSH_SENDER_PATH = "plugins/push-notifications/sender.ts";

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
  /(?:https?:\/\/)?(?:[a-z0-9*.-]*\.)?(?:getbb\.app|vibecodethis\.site|posthog\.com|exp\.host|registry\.npmjs\.org\/bb-app|github\.com\/get-bb\/bb\/releases|api\.github\.com\/repos\/get-bb\/bb\/releases)(?:[:/?#][^\s"'`<>)}\]$]*)?/giu;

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
  ".github/workflows/holepunch-p2p-gate.yml",
  "config/bb-decloud-allowlist.json",
  "docs/FORK_UPSTREAM_SYNC.md",
  "scripts/check-decloud.mjs",
  "scripts/sync-upstream.mjs",
  "scripts/sync-upstream.test.mjs",
]);

function normalizePath(filePath) {
  return filePath.split("\\").join("/");
}

export function stripJsComments(source) {
  let out = "";
  let i = 0;
  const n = source.length;
  const templateBraceDepths = [];
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;

  while (i < n) {
    const ch = source[i];
    const next = i + 1 < n ? source[i + 1] : "";

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out += "\n";
      } else {
        out += " ";
      }
      i += 1;
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        out += "  ";
        i += 2;
      } else {
        out += ch === "\n" ? "\n" : " ";
        i += 1;
      }
      continue;
    }

    if (inSingle) {
      out += ch;
      if (ch === "\\" && i + 1 < n) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "'") inSingle = false;
      i += 1;
      continue;
    }

    if (inDouble) {
      out += ch;
      if (ch === "\\" && i + 1 < n) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"') inDouble = false;
      i += 1;
      continue;
    }

    if (inTemplate) {
      out += ch;
      if (ch === "\\" && i + 1 < n) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "$" && next === "{") {
        out += "{";
        inTemplate = false;
        templateBraceDepths.push(1);
        i += 2;
        continue;
      }
      if (ch === "`") inTemplate = false;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      out += "  ";
      i += 2;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      out += "  ";
      i += 2;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "`") {
      inTemplate = true;
      out += ch;
      i += 1;
      continue;
    }
    if (templateBraceDepths.length > 0) {
      if (ch === "{") {
        templateBraceDepths[templateBraceDepths.length - 1] += 1;
      } else if (ch === "}") {
        templateBraceDepths[templateBraceDepths.length - 1] -= 1;
        if (templateBraceDepths[templateBraceDepths.length - 1] === 0) {
          templateBraceDepths.pop();
          inTemplate = true;
        }
      }
    }
    out += ch;
    i += 1;
  }

  return out;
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
    execFileSync(
      "git",
      ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
      {
        cwd: root,
        stdio: ["ignore", "ignore", "ignore"],
      },
    );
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
  const seenKeys = new Set();
  for (const entry of parsed.entries) {
    if (
      typeof entry.file !== "string" ||
      typeof entry.pattern !== "string" ||
      entry.pattern.trim().length === 0 ||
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
    const dedupeKey = `${key}\0${entry.pattern}`;
    if (seenKeys.has(dedupeKey)) {
      throw new Error(
        `Duplicate allowlist entry for ${key} (${entry.pattern}) in ${ALLOWLIST_PATH}`,
      );
    }
    seenKeys.add(dedupeKey);
    const compiled = {
      ...entry,
      file: key,
      regex: new RegExp(`^(?:${entry.pattern})$`, "iu"),
    };
    const list = byFile.get(key);
    if (list) {
      list.push(compiled);
    } else {
      byFile.set(key, [compiled]);
    }
  }
  const patchSurfaceAllowlist = new Set(
    parsed.patchSurfaceAllowlist.map((file) => normalizePath(file)),
  );
  return { byFile, patchSurfaceAllowlist };
}

export function parseBuiltinPlugins(root) {
  const source = stripJsComments(
    readFileSync(path.join(root, BUILTIN_REGISTRY_PATH), "utf8"),
  );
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
  const envVarsSource = stripJsComments(
    readFileSync(path.join(root, ENV_VARS_PATH), "utf8"),
  );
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

  const providerSource = stripJsComments(
    readFileSync(path.join(root, DESKTOP_UPDATE_PROVIDER_PATH), "utf8"),
  );
  if (
    !/export\s+const\s+BB_ALLOW_UPSTREAM_AUTO_UPDATE_ENV\s*=\s*"BB_ALLOW_UPSTREAM_AUTO_UPDATE"\s*;/u.test(
      providerSource,
    ) ||
    !/export\s+function\s+isUpstreamDesktopAutoUpdateAllowed\s*\([^)]*\)\s*:\s*boolean\s*\{\s*return\s+env\[BB_ALLOW_UPSTREAM_AUTO_UPDATE_ENV\]\s*===\s*"1"\s*;\s*\}/u.test(
      providerSource,
    ) ||
    !/export\s+function\s+resolveDesktopUpdateSupport\s*\([^)]*\)\s*:\s*DesktopUpdateSupport\s*\{\s*if\s*\(\s*!isUpstreamDesktopAutoUpdateAllowed\(\s*args\.env\s*\)\s*\)\s*\{\s*return\s*\{\s*autoUpdate:\s*false\s*,\s*versionCheck:\s*false\s*\}\s*;\s*\}/u.test(
      providerSource,
    )
  ) {
    errors.push(
      `${DESKTOP_UPDATE_PROVIDER_PATH} [decloud-guard] Expected active fail-closed BB_ALLOW_UPSTREAM_AUTO_UPDATE guard at the entry of resolveDesktopUpdateSupport.`,
    );
  }

  const autoUpdateSource = stripJsComments(
    readFileSync(path.join(root, DESKTOP_AUTO_UPDATE_PATH), "utf8"),
  );
  if (
    !/export\s+function\s+shouldEnableDesktopAutoUpdate\s*\([^)]*\)\s*:\s*boolean\s*\{\s*if\s*\(\s*!isUpstreamDesktopAutoUpdateAllowed\(\s*args\.env\s*\)\s*\)\s*\{\s*return\s+false\s*;\s*\}/u.test(
      autoUpdateSource,
    )
  ) {
    errors.push(
      `${DESKTOP_AUTO_UPDATE_PATH} [decloud-guard] Expected active fail-closed isUpstreamDesktopAutoUpdateAllowed guard at the entry of shouldEnableDesktopAutoUpdate.`,
    );
  }

  const appVersionSource = stripJsComments(
    readFileSync(path.join(root, APP_VERSION_PATH), "utf8"),
  );
  if (
    !/export\s+const\s+BB_ALLOW_UPSTREAM_VERSION_CHECK_ENV\s*=\s*"BB_ALLOW_UPSTREAM_VERSION_CHECK"\s*;/u.test(
      appVersionSource,
    ) ||
    !/async\s+getSystemVersion\s*\([^)]*\)\s*:\s*Promise<SystemVersionResponse>\s*\{\s*const\s+baseResponse\s*:\s*SystemVersionResponse\s*=\s*\{[\s\S]{0,400}?\}\s*;\s*if\s*\(\s*config\.isDevelopment\s*\|\|\s*installKind\s*===\s*"source"\s*\|\|\s*env\[BB_ALLOW_UPSTREAM_VERSION_CHECK_ENV\]\s*!==\s*"1"\s*\)\s*\{\s*return\s+baseResponse\s*;\s*\}/u.test(
      appVersionSource,
    )
  ) {
    errors.push(
      `${APP_VERSION_PATH} [decloud-guard] Expected active fail-closed BB_ALLOW_UPSTREAM_VERSION_CHECK guard at the entry of getSystemVersion.`,
    );
  }

  const mobileReleasesSource = stripJsComments(
    readFileSync(path.join(root, MOBILE_RELEASES_PATH), "utf8"),
  );
  if (
    !/export\s+const\s+BB_ALLOW_UPSTREAM_MOBILE_RELEASES_ENV\s*=\s*"BB_ALLOW_UPSTREAM_MOBILE_RELEASES"\s*;/u.test(
      mobileReleasesSource,
    ) ||
    !/export\s+function\s+createMobileAppReleaseService\s*\([^)]*\)\s*\{[\s\S]{0,200}?return\s*\(\s*\)\s*=>\s*\{\s*if\s*\(\s*env\[BB_ALLOW_UPSTREAM_MOBILE_RELEASES_ENV\]\s*!==\s*"1"\s*\)\s*\{\s*return\s+Promise\.resolve\(\{\s*android:\s*null\s*\}\)\s*;\s*\}/u.test(
      mobileReleasesSource,
    )
  ) {
    errors.push(
      `${MOBILE_RELEASES_PATH} [decloud-guard] Expected active fail-closed BB_ALLOW_UPSTREAM_MOBILE_RELEASES guard at the entry of createMobileAppReleaseService.`,
    );
  }

  const catalogServiceSource = stripJsComments(
    readFileSync(path.join(root, PLUGIN_CATALOG_SERVICE_PATH), "utf8"),
  );
  if (
    !/function\s+isCuratedDisabled\s*\([^)]*\)\s*:\s*boolean\s*\{\s*return\s*\(\s*curatedManifestUrls\s*===\s*null\s*&&\s*row\.name\s*===\s*CURATED_PLUGIN_MARKETPLACE_NAME\s*\)\s*;\s*\}/u.test(
      catalogServiceSource,
    ) ||
    !/function\s+orderedMarketplaces\s*\(\s*\)\s*:\s*PluginMarketplaceRow\[\]\s*\{\s*return\s+listPluginMarketplaces\(deps\.db\)\s*\.filter\(\s*\(row\)\s*=>\s*!isCuratedDisabled\(row\)\s*\)/u.test(
      catalogServiceSource,
    )
  ) {
    errors.push(
      `${PLUGIN_CATALOG_SERVICE_PATH} [decloud-guard] Expected active isCuratedDisabled exclusion at the entry of orderedMarketplaces.`,
    );
  }

  const pushSenderSource = stripJsComments(
    readFileSync(path.join(root, PUSH_SENDER_PATH), "utf8"),
  );
  if (
    !/export\s+const\s+BB_ALLOW_EXPO_PUSH_ENV\s*=\s*"BB_ALLOW_EXPO_PUSH"\s*;/u.test(
      pushSenderSource,
    ) ||
    !/export\s+function\s+isExpoPushAllowed\s*\([^)]*\)\s*:\s*boolean\s*\{\s*return\s+env\[BB_ALLOW_EXPO_PUSH_ENV\]\s*===\s*"1"\s*;\s*\}/u.test(
      pushSenderSource,
    ) ||
    !/async\s+function\s+sendBatch\s*\([^)]*\)\s*:\s*Promise<BatchResult>\s*\{\s*if\s*\(\s*!isExpoPushAllowed\(env\)\s*\)\s*\{\s*return\s*\{/u.test(
      pushSenderSource,
    ) ||
    !/async\s+function\s+sweepExpoReceipts\s*\(\s*\)\s*:\s*Promise<void>\s*\{\s*if\s*\(\s*!running\s*\|\|\s*!isExpoPushAllowed\(env\)\s*\)\s*return\s*;/u.test(
      pushSenderSource,
    )
  ) {
    errors.push(
      `${PUSH_SENDER_PATH} [decloud-guard] Expected active fail-closed BB_ALLOW_EXPO_PUSH guards at the entry of sendBatch and sweepExpoReceipts.`,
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
    const allowedEntries = allowlistByFile.get(file);
    if (!allowedEntries || allowedEntries.length === 0) {
      for (const hit of hits) {
        errors.push(
          `${file}:${hit.line} [decloud-url] Unallowlisted cloud/proprietary endpoint literal ${JSON.stringify(hit.text)}.`,
        );
      }
      continue;
    }
    const countsByEntry = new Map(allowedEntries.map((entry) => [entry, 0]));
    for (const hit of hits) {
      const matchedEntries = allowedEntries.filter((entry) =>
        entry.regex.test(hit.text),
      );
      if (matchedEntries.length === 0) {
        errors.push(
          `${file}:${hit.line} [decloud-url] Endpoint literal ${JSON.stringify(hit.text)} does not match any anchored allowlist pattern for ${file}.`,
        );
        continue;
      }
      if (matchedEntries.length > 1) {
        errors.push(
          `${file}:${hit.line} [decloud-url] Endpoint literal ${JSON.stringify(hit.text)} matched multiple allowlist patterns in ${ALLOWLIST_PATH}; make patterns disjoint.`,
        );
        continue;
      }
      const matched = matchedEntries[0];
      countsByEntry.set(matched, (countsByEntry.get(matched) ?? 0) + 1);
    }
    for (const [entry, actualCount] of countsByEntry.entries()) {
      if (actualCount !== entry.count) {
        errors.push(
          `${file} [decloud-url] Count mismatch for pattern /${entry.pattern}/i: found ${actualCount} hit(s), allowlist requires exactly ${entry.count}.`,
        );
      }
    }
  }

  for (const [file, allowedEntries] of [...allowlistByFile.entries()].sort(
    ([a], [b]) => a.localeCompare(b),
  )) {
    if (!matchesByFile.has(file)) {
      for (const allowed of allowedEntries) {
        errors.push(
          `${file} [decloud-url] Stale allowlist entry (/${allowed.pattern}/i): expected ${allowed.count} hit(s), found 0. Remove it from ${ALLOWLIST_PATH}.`,
        );
      }
    }
  }
}

function resolveBaseRef(root, explicitBaseRef) {
  if (explicitBaseRef !== undefined) {
    if (!tryGitRef(root, explicitBaseRef)) {
      throw new Error(
        `[patch-surface] Specified --base ref ${JSON.stringify(explicitBaseRef)} does not resolve to a commit.`,
      );
    }
    return explicitBaseRef;
  }
  for (const candidate of ["upstream/main", "origin/main", "main"]) {
    if (tryGitRef(root, candidate)) {
      return candidate;
    }
  }
  throw new Error(
    "[patch-surface] Could not resolve a base ref (tried upstream/main, origin/main, main). Pass --base <ref>.",
  );
}

function resolveMergeBase(root, baseRef) {
  try {
    const mergeBase = runGit(root, ["merge-base", baseRef, "HEAD"]).trim();
    if (!mergeBase) {
      throw new Error("empty merge-base");
    }
    return mergeBase;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `[patch-surface] Failed to compute git merge-base between ${baseRef} and HEAD: ${message}`,
    );
  }
}

function isForkOwned(rel) {
  return (
    FORK_OWNED_FILES.has(rel) ||
    FORK_OWNED_PREFIXES.some((prefix) => rel.startsWith(prefix))
  );
}

function collectChangedFiles(root, baseRef) {
  const mergeBase = resolveMergeBase(root, baseRef);
  const changed = new Set();
  const committed = runGit(root, [
    "diff",
    "--no-renames",
    "--name-only",
    "-z",
    mergeBase,
    "HEAD",
  ]);
  for (const entry of committed.split("\0")) {
    if (entry) changed.add(normalizePath(entry));
  }
  const workingTree = runGit(root, [
    "status",
    "--porcelain=v1",
    "-z",
    "--no-renames",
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

function checkPatchSurface(
  root,
  explicitBaseRef,
  patchSurfaceAllowlist,
  errors,
) {
  let baseRef;
  let changedFiles;
  try {
    baseRef = resolveBaseRef(root, explicitBaseRef);
    changedFiles = collectChangedFiles(root, baseRef);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
    return { baseRef: explicitBaseRef ?? "(unresolved)", changedCount: 0 };
  }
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
  return { baseRef, changedCount: changedFiles.length };
}

export function main(argv = process.argv.slice(2), root = undefined) {
  const resolvedRoot =
    root ??
    process.env.BB_DECLOUD_ROOT ??
    fileURLToPath(new URL("..", import.meta.url));
  const shouldCheckPatchSurface = argv.includes("--check-patch-surface");
  const baseIndex = argv.indexOf("--base");
  let explicitBaseRef;
  if (baseIndex >= 0) {
    const value = argv[baseIndex + 1];
    if (!value || value.startsWith("-")) {
      console.error("Decloud check FAILED (1 issue(s)):");
      console.error("  - [patch-surface] --base requires a git ref argument.");
      return 1;
    }
    explicitBaseRef = value;
  }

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

  let patchResult = null;
  if (shouldCheckPatchSurface) {
    patchResult = checkPatchSurface(
      resolvedRoot,
      explicitBaseRef,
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
    (sum, entries) =>
      sum + entries.reduce((entrySum, entry) => entrySum + entry.count, 0),
    0,
  );
  const patchNote =
    patchResult !== null
      ? `, patch surface verified (${patchResult.changedCount} changed file(s) vs ${patchResult.baseRef})`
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

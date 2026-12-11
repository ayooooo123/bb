import {
  cp,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
} from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

const pluginRoot = path.resolve(import.meta.dirname, "..");
const outNodeModules = path.join(pluginRoot, "dist", "node_modules");

const transportPkgPath = await realpath(
  path.join(pluginRoot, "node_modules", "@bb", "holepunch-p2p", "package.json"),
);
const transportRequire = createRequire(transportPkgPath);

const PRUNE_TARGET_ENV = process.env.BB_P2P_PRUNE_PREBUILDS_TARGET?.trim();
const ALLOWED_PREBUILD_TARGETS =
  PRUNE_TARGET_ENV && PRUNE_TARGET_ENV.length > 0
    ? new Set(
        PRUNE_TARGET_ENV.split(",")
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0),
      )
    : null;

async function exists(targetPath) {
  try {
    await stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function findPackageRoot(resolvedEntryPath) {
  let current = path.dirname(await realpath(resolvedEntryPath));
  while (true) {
    const candidate = path.join(current, "package.json");
    if (await exists(candidate)) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      throw new Error(
        `Could not locate package.json above ${resolvedEntryPath}`,
      );
    }
    current = parent;
  }
}

async function pruneForeignPrebuilds(pkgDestDir) {
  if (ALLOWED_PREBUILD_TARGETS === null) {
    return;
  }
  const prebuildsDir = path.join(pkgDestDir, "prebuilds");
  if (!(await exists(prebuildsDir))) {
    return;
  }
  const entries = await readdir(prebuildsDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!ALLOWED_PREBUILD_TARGETS.has(entry.name)) {
      await rm(path.join(prebuildsDir, entry.name), {
        recursive: true,
        force: true,
      });
    }
  }
}

async function copyPackageDirectory(srcRealDir, destDir) {
  await mkdir(path.dirname(destDir), { recursive: true });
  await cp(srcRealDir, destDir, {
    recursive: true,
    dereference: true,
    filter: (src) => {
      const rel = path.relative(srcRealDir, src);
      if (rel === "") return true;
      const top = rel.split(path.sep)[0];
      return top !== "node_modules" && top !== ".git";
    },
  });
  await pruneForeignPrebuilds(destDir);
}

await rm(outNodeModules, { recursive: true, force: true });
await mkdir(outNodeModules, { recursive: true });

const topLevelByName = new Map();
const visitedEdges = new Set();
const copiedNativePackages = new Set();

async function stagePackage(specifier, fromRequire, parentDestDir) {
  let resolvedPath;
  try {
    resolvedPath = fromRequire.resolve(`${specifier}/package.json`);
  } catch {
    try {
      resolvedPath = fromRequire.resolve(specifier);
    } catch {
      return false;
    }
  }

  const srcRealDir = await findPackageRoot(resolvedPath);
  const pkgJson = JSON.parse(
    await readFile(path.join(srcRealDir, "package.json"), "utf8"),
  );
  const pkgName =
    typeof pkgJson.name === "string" && pkgJson.name.length > 0
      ? pkgJson.name
      : specifier;

  let destDir;
  const existingTop = topLevelByName.get(pkgName);
  if (existingTop === undefined) {
    topLevelByName.set(pkgName, srcRealDir);
    destDir = path.join(outNodeModules, pkgName);
  } else if (existingTop === srcRealDir) {
    return true;
  } else if (parentDestDir !== null) {
    destDir = path.join(parentDestDir, "node_modules", pkgName);
  } else {
    destDir = path.join(outNodeModules, pkgName);
  }

  const edgeKey = `${destDir}\0${srcRealDir}`;
  if (visitedEdges.has(edgeKey)) {
    return true;
  }
  visitedEdges.add(edgeKey);

  await copyPackageDirectory(srcRealDir, destDir);
  if (pkgName === "udx-native" || pkgName === "sodium-native") {
    copiedNativePackages.add(pkgName);
  }

  const childRequire = createRequire(path.join(srcRealDir, "package.json"));
  const depNames = new Set([
    ...Object.keys(pkgJson.dependencies ?? {}),
    ...Object.keys(pkgJson.optionalDependencies ?? {}),
  ]);
  if (pkgName === "bogon") {
    depNames.add("b4a");
  }

  for (const depName of depNames) {
    await stagePackage(depName, childRequire, destDir);
  }
  return true;
}

const stagedHyperdht = await stagePackage("hyperdht", transportRequire, null);
if (!stagedHyperdht) {
  throw new Error(
    "Failed to stage hyperdht runtime package for holepunch-p2p plugin",
  );
}
for (const requiredNative of ["udx-native", "sodium-native"]) {
  if (!copiedNativePackages.has(requiredNative)) {
    throw new Error(
      `Missing required native dependency "${requiredNative}" in staged holepunch-p2p runtime`,
    );
  }
}

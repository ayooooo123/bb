import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const workletDir = import.meta.dirname;
const moduleRoot = path.resolve(workletDir, "..");
const assetsDir = path.join(moduleRoot, "android/src/main/generated-assets");
const jniLibsDir = path.join(moduleRoot, "android/src/main/generated-jniLibs");
const host = "android-arm64";
const abi = "arm64-v8a";

const bareKitLibPath =
  process.env.BB_BARE_KIT_LIB_PATH ||
  path.join(moduleRoot, "vendor/bare-kit/android", abi, "libbare-kit.so");

if (!fs.existsSync(bareKitLibPath)) {
  throw new Error(
    `libbare-kit.so missing at ${bareKitLibPath}. Set BB_BARE_KIT_LIB_PATH or copy it into vendor/bare-kit/android/${abi}/.`,
  );
}

for (const dir of [assetsDir, jniLibsDir]) {
  fs.rmSync(dir, { recursive: true, force: true });
}
const abiLibsDir = path.join(jniLibsDir, abi);
fs.mkdirSync(assetsDir, { recursive: true });
fs.mkdirSync(abiLibsDir, { recursive: true });

const entry = path.join(workletDir, "index.js");
const imports = path.join(workletDir, "imports.json");
const bundle = path.join(assetsDir, "bb-p2p-worklet.bundle");

execFileSync(
  process.execPath,
  [
    path.join(workletDir, "node_modules/bare-pack/bin.js"),
    "--linked",
    "--host",
    host,
    "--imports",
    imports,
    "--out",
    bundle,
    entry,
  ],
  { cwd: workletDir, stdio: "inherit" },
);

const link = (await import("bare-link")).default;
const importsJson = JSON.parse(fs.readFileSync(imports, "utf8"));
for await (const resource of link(entry, {
  hosts: [host],
  imports: importsJson,
  out: jniLibsDir,
})) {
  console.log("linked", path.basename(resource));
}

// React Native already bundles libc++_shared.so; strip any copy linked by Bare addons
// so mergeReleaseNativeLibs never collides or ships a mismatched C++ runtime.
const duplicateCppRuntime = path.join(abiLibsDir, "libc++_shared.so");
if (fs.existsSync(duplicateCppRuntime)) {
  fs.rmSync(duplicateCppRuntime, { force: true });
}

fs.copyFileSync(bareKitLibPath, path.join(abiLibsDir, "libbare-kit.so"));

if (fs.existsSync(duplicateCppRuntime)) {
  throw new Error(
    `Forbidden duplicate libc++_shared.so present in ${abiLibsDir}`,
  );
}

const packedLibs = fs.readdirSync(abiLibsDir).sort();
console.log(
  `packed ${path.basename(bundle)} (${(fs.statSync(bundle).size / 1048576).toFixed(2)} MB) and ${packedLibs.length} ${abi} libraries: ${packedLibs.join(", ")}`,
);

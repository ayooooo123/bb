import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const workletDir = import.meta.dirname;
const moduleRoot = path.resolve(workletDir, "..");
const assetsDir = path.join(moduleRoot, "android/src/main/generated-assets");
const jniLibsDir = path.join(moduleRoot, "android/src/main/generated-jniLibs");
const host = "android-arm64";
const abi = "arm64-v8a";
const EXPECTED_BARE_KIT_ARM64_SHA256 =
  "f69c41407b6ccf29201877173f10b80375b37f724991ec02ea2b39f3fc36e84b";

const bareKitLibPath =
  process.env.BB_BARE_KIT_LIB_PATH ||
  path.join(moduleRoot, "vendor/bare-kit/android", abi, "libbare-kit.so");

if (!fs.existsSync(bareKitLibPath)) {
  throw new Error(
    `libbare-kit.so missing at ${bareKitLibPath}. Set BB_BARE_KIT_LIB_PATH or copy the verified arm64-v8a libbare-kit.so (sha256 ${EXPECTED_BARE_KIT_ARM64_SHA256}) into vendor/bare-kit/android/${abi}/.`,
  );
}

const bareKitBytes = fs.readFileSync(bareKitLibPath);
const bareKitSha256 = crypto
  .createHash("sha256")
  .update(bareKitBytes)
  .digest("hex");
if (
  process.env.BB_ALLOW_CUSTOM_BARE_KIT !== "1" &&
  bareKitSha256 !== EXPECTED_BARE_KIT_ARM64_SHA256
) {
  throw new Error(
    `libbare-kit.so SHA256 mismatch: expected ${EXPECTED_BARE_KIT_ARM64_SHA256}, got ${bareKitSha256}. Set BB_ALLOW_CUSTOM_BARE_KIT=1 only when testing a custom BareKit binary.`,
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

const duplicateCppRuntime = path.join(abiLibsDir, "libc++_shared.so");
if (fs.existsSync(duplicateCppRuntime)) {
  fs.rmSync(duplicateCppRuntime, { force: true });
}

fs.writeFileSync(path.join(abiLibsDir, "libbare-kit.so"), bareKitBytes, {
  mode: 0o755,
});

if (fs.existsSync(duplicateCppRuntime)) {
  throw new Error(
    `Forbidden duplicate libc++_shared.so present in ${abiLibsDir}`,
  );
}

const packedLibs = fs.readdirSync(abiLibsDir).sort();
console.log(
  `packed ${path.basename(bundle)} (${(fs.statSync(bundle).size / 1048576).toFixed(2)} MB) and ${packedLibs.length} ${abi} libraries (libbare-kit.so sha256=${bareKitSha256.slice(0, 12)}...): ${packedLibs.join(", ")}`,
);

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import zlib from "node:zlib";

const workletDir = import.meta.dirname;
const moduleRoot = path.resolve(workletDir, "..");
const assetsDir = path.join(moduleRoot, "android/src/main/generated-assets");
const jniLibsDir = path.join(moduleRoot, "android/src/main/generated-jniLibs");

const BARE_KIT_PREBUILDS_VERSION = "v0.2.10";
const BARE_KIT_PREBUILDS_URL = `https://github.com/holepunchto/bare-kit-kotlin/releases/download/${BARE_KIT_PREBUILDS_VERSION}/prebuilds.zip`;
const BARE_KIT_PREBUILDS_ZIP_SHA256 =
  "7efd3f1c71f589fdefae5ebad04625f7b30a5817d4995570e35ac59c78008bc3";

const ABI_TARGETS = {
  "arm64-v8a": {
    host: "android-arm64",
    zipEntry: "prebuilds/quickjs/android/arm64-v8a/libbare-kit.so",
    expectedSha256:
      "0f94de0fd082666164722b0a4a529bd5b72143477be5e9d399215602fc9f6d18",
  },
  x86_64: {
    host: "android-x64",
    zipEntry: "prebuilds/quickjs/android/x86_64/libbare-kit.so",
    expectedSha256:
      "44b4fd1a8f46e41b97020c12ac17a7218b349e8726885f2fa672083905e0fd81",
  },
};

function parseRequestedAbis(argv) {
  let raw = process.env.BB_BARE_KIT_ABIS || "";
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--abi" && typeof argv[i + 1] === "string") {
      raw = argv[i + 1];
      i += 1;
    } else if (argv[i].startsWith("--abi=")) {
      raw = argv[i].slice("--abi=".length);
    }
  }
  const tokens = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const selected =
    tokens.length > 0 ? Array.from(new Set(tokens)) : ["arm64-v8a"];
  for (const abi of selected) {
    if (!(abi in ABI_TARGETS)) {
      throw new Error(
        `Unsupported Android ABI "${abi}". Supported ABIs: ${Object.keys(ABI_TARGETS).join(", ")}.`,
      );
    }
  }
  return selected;
}

function sha256Buffer(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  try {
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    while (true) {
      const read = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (read <= 0) break;
      hash.update(chunk.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function extractZipEntry(zipBuffer, targetEntry) {
  const minEocdOffset = Math.max(0, zipBuffer.length - 65557);
  let eocdOffset = -1;
  for (
    let offset = zipBuffer.length - 22;
    offset >= minEocdOffset;
    offset -= 1
  ) {
    if (zipBuffer.readUInt32LE(offset) === 0x06054b50) {
      eocdOffset = offset;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Invalid BareKit prebuilds archive: missing ZIP EOCD");
  }
  const cdSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
  const cdEnd = cdOffset + cdSize;
  let pos = cdOffset;
  while (pos < cdEnd) {
    if (zipBuffer.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error(
        "Invalid BareKit prebuilds archive: corrupt central directory",
      );
    }
    const compressionMethod = zipBuffer.readUInt16LE(pos + 10);
    const compressedSize = zipBuffer.readUInt32LE(pos + 20);
    const nameLen = zipBuffer.readUInt16LE(pos + 28);
    const extraLen = zipBuffer.readUInt16LE(pos + 30);
    const commentLen = zipBuffer.readUInt16LE(pos + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(pos + 42);
    const name = zipBuffer.toString("utf8", pos + 46, pos + 46 + nameLen);
    if (name === targetEntry) {
      if (zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
        throw new Error(`Corrupt local header for ${targetEntry}`);
      }
      const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
      const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
      const compressed = zipBuffer.subarray(
        dataStart,
        dataStart + compressedSize,
      );
      if (compressionMethod === 0) {
        return Buffer.from(compressed);
      }
      if (compressionMethod === 8) {
        return zlib.inflateRawSync(compressed);
      }
      throw new Error(
        `Unsupported ZIP compression method ${compressionMethod} for ${targetEntry}`,
      );
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error(`Missing ${targetEntry} in BareKit prebuilds archive`);
}

async function downloadPrebuildsArchive(destPath) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.${process.pid}.tmp`;
  console.log(
    `downloading BareKit ${BARE_KIT_PREBUILDS_VERSION} prebuilds from ${BARE_KIT_PREBUILDS_URL}`,
  );
  const response = await fetch(BARE_KIT_PREBUILDS_URL, { redirect: "follow" });
  if (!response.ok || !response.body) {
    throw new Error(
      `Failed to download BareKit prebuilds (${response.status} ${response.statusText})`,
    );
  }
  const hash = crypto.createHash("sha256");
  const writer = fs.createWriteStream(tmpPath);
  const reader = Readable.fromWeb(response.body);
  try {
    await new Promise((resolve, reject) => {
      reader.on("data", (chunk) => {
        hash.update(chunk);
      });
      reader.on("error", reject);
      writer.on("error", reject);
      writer.on("finish", resolve);
      reader.pipe(writer);
    });
    const actualSha256 = hash.digest("hex");
    if (actualSha256 !== BARE_KIT_PREBUILDS_ZIP_SHA256) {
      throw new Error(
        `BareKit prebuilds.zip SHA256 mismatch: expected ${BARE_KIT_PREBUILDS_ZIP_SHA256}, got ${actualSha256}`,
      );
    }
    fs.renameSync(tmpPath, destPath);
  } catch (error) {
    fs.rmSync(tmpPath, { force: true });
    throw error;
  }
}

async function ensureBareKitLibraries(requestedAbis) {
  const customLibPath = process.env.BB_BARE_KIT_LIB_PATH;
  const allowCustom = process.env.BB_ALLOW_CUSTOM_BARE_KIT === "1";

  if (customLibPath) {
    if (requestedAbis.length !== 1) {
      throw new Error(
        "BB_BARE_KIT_LIB_PATH can only be used when packing a single ABI",
      );
    }
    const abi = requestedAbis[0];
    if (!fs.existsSync(customLibPath)) {
      throw new Error(`BB_BARE_KIT_LIB_PATH does not exist: ${customLibPath}`);
    }
    const bytes = fs.readFileSync(customLibPath);
    const sha256 = sha256Buffer(bytes);
    if (!allowCustom && sha256 !== ABI_TARGETS[abi].expectedSha256) {
      throw new Error(
        `libbare-kit.so (${abi}) SHA256 mismatch: expected ${ABI_TARGETS[abi].expectedSha256}, got ${sha256}. Set BB_ALLOW_CUSTOM_BARE_KIT=1 only when testing a custom BareKit binary.`,
      );
    }
    return new Map([[abi, { bytes, sha256 }]]);
  }

  const resolved = new Map();
  const missing = [];
  for (const abi of requestedAbis) {
    const cachedPath = path.join(
      moduleRoot,
      "vendor/bare-kit/android",
      abi,
      "libbare-kit.so",
    );
    if (fs.existsSync(cachedPath)) {
      const bytes = fs.readFileSync(cachedPath);
      const sha256 = sha256Buffer(bytes);
      if (sha256 === ABI_TARGETS[abi].expectedSha256 || allowCustom) {
        resolved.set(abi, { bytes, sha256 });
        continue;
      }
    }
    missing.push(abi);
  }

  if (missing.length > 0) {
    const localZipOverride = process.env.BB_BARE_KIT_PREBUILDS_ZIP;
    const tempZipPath =
      localZipOverride ||
      path.join(
        moduleRoot,
        "vendor/bare-kit/cache",
        `bare-kit-kotlin-${BARE_KIT_PREBUILDS_VERSION}-prebuilds.zip`,
      );
    const shouldDeleteZip = !localZipOverride;
    try {
      if (localZipOverride) {
        if (!fs.existsSync(localZipOverride)) {
          throw new Error(
            `BB_BARE_KIT_PREBUILDS_ZIP does not exist: ${localZipOverride}`,
          );
        }
        const actualSha256 = sha256File(localZipOverride);
        if (!allowCustom && actualSha256 !== BARE_KIT_PREBUILDS_ZIP_SHA256) {
          throw new Error(
            `BB_BARE_KIT_PREBUILDS_ZIP SHA256 mismatch: expected ${BARE_KIT_PREBUILDS_ZIP_SHA256}, got ${actualSha256}`,
          );
        }
      } else {
        await downloadPrebuildsArchive(tempZipPath);
      }

      const zipBuffer = fs.readFileSync(tempZipPath);
      for (const [abi, target] of Object.entries(ABI_TARGETS)) {
        const extracted = extractZipEntry(zipBuffer, target.zipEntry);
        const sha256 = sha256Buffer(extracted);
        if (!allowCustom && sha256 !== target.expectedSha256) {
          throw new Error(
            `Extracted ${abi} libbare-kit.so SHA256 mismatch: expected ${target.expectedSha256}, got ${sha256}`,
          );
        }
        const vendorPath = path.join(
          moduleRoot,
          "vendor/bare-kit/android",
          abi,
          "libbare-kit.so",
        );
        fs.mkdirSync(path.dirname(vendorPath), { recursive: true });
        fs.writeFileSync(vendorPath, extracted, { mode: 0o755 });
        if (requestedAbis.includes(abi)) {
          resolved.set(abi, { bytes: extracted, sha256 });
        }
      }
    } finally {
      if (shouldDeleteZip) {
        fs.rmSync(tempZipPath, { force: true });
      }
    }
  }

  return resolved;
}

const requestedAbis = parseRequestedAbis(process.argv.slice(2));
const requestedHosts = requestedAbis.map((abi) => ABI_TARGETS[abi].host);
const bareKitByAbi = await ensureBareKitLibraries(requestedAbis);

for (const dir of [assetsDir, jniLibsDir]) {
  fs.rmSync(dir, { recursive: true, force: true });
}
fs.mkdirSync(assetsDir, { recursive: true });
for (const abi of requestedAbis) {
  fs.mkdirSync(path.join(jniLibsDir, abi), { recursive: true });
}

const entry = path.join(workletDir, "index.js");
const imports = path.join(workletDir, "imports.json");
const bundle = path.join(assetsDir, "bb-p2p-worklet.bundle");

const packArgs = [
  path.join(workletDir, "node_modules/bare-pack/bin.js"),
  "--linked",
  ...requestedHosts.flatMap((host) => ["--host", host]),
  "--imports",
  imports,
  "--out",
  bundle,
  entry,
];

execFileSync(process.execPath, packArgs, { cwd: workletDir, stdio: "inherit" });

const link = (await import("bare-link")).default;
const importsJson = JSON.parse(fs.readFileSync(imports, "utf8"));
for await (const resource of link(entry, {
  hosts: requestedHosts,
  imports: importsJson,
  out: jniLibsDir,
})) {
  console.log("linked", path.relative(jniLibsDir, resource));
}

for (const abi of requestedAbis) {
  const abiLibsDir = path.join(jniLibsDir, abi);
  const duplicateCppRuntime = path.join(abiLibsDir, "libc++_shared.so");
  if (fs.existsSync(duplicateCppRuntime)) {
    fs.rmSync(duplicateCppRuntime, { force: true });
  }
  const bareKit = bareKitByAbi.get(abi);
  if (!bareKit) {
    throw new Error(`Missing verified libbare-kit.so for ${abi}`);
  }
  fs.writeFileSync(path.join(abiLibsDir, "libbare-kit.so"), bareKit.bytes, {
    mode: 0o755,
  });
  if (fs.existsSync(duplicateCppRuntime)) {
    throw new Error(
      `Forbidden duplicate libc++_shared.so present in ${abiLibsDir}`,
    );
  }
  const packedLibs = fs.readdirSync(abiLibsDir).sort();
  console.log(
    `packed ${path.basename(bundle)} (${(fs.statSync(bundle).size / 1048576).toFixed(2)} MB) and ${packedLibs.length} ${abi} libraries (libbare-kit.so sha256=${bareKit.sha256.slice(0, 12)}...): ${packedLibs.join(", ")}`,
  );
}

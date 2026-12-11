import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

const UNREADABLE_ERROR_CODES = new Set([
  "EPERM",
  "EACCES",
  "EBUSY",
  "EMFILE",
  "ENFILE",
  "EIO",
]);

const PERMISSION_DENIED_CODES = new Set(["EPERM", "EACCES", "EROFS"]);

function errorCode(error: unknown): string | undefined {
  if (error instanceof Error && "code" in error) {
    const code = (error as NodeJS.ErrnoException).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

export function isUnreadableError(error: unknown): boolean {
  const code = errorCode(error);
  return code !== undefined && UNREADABLE_ERROR_CODES.has(code);
}

export function hardenExistingSecureFile(targetPath: string): void {
  if (process.platform === "win32") {
    return;
  }
  try {
    const dir = dirname(targetPath);
    if (existsSync(dir)) {
      chmodSync(dir, 0o700);
    }
    if (existsSync(targetPath)) {
      chmodSync(targetPath, 0o600);
    }
  } catch (error) {
    const code = errorCode(error);
    if (code === undefined || !PERMISSION_DENIED_CODES.has(code)) {
      throw error;
    }
  }
}

function fsyncFileBestEffort(filePath: string): void {
  const fd = openSync(filePath, process.platform === "win32" ? "r+" : "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function writeSecureJsonFile(targetPath: string, value: unknown): void {
  const dir = dirname(targetPath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if (process.platform !== "win32") {
    try {
      chmodSync(dir, 0o700);
    } catch (error) {
      const code = errorCode(error);
      if (code === undefined || !PERMISSION_DENIED_CODES.has(code)) {
        throw error;
      }
    }
  }

  const contents = `${JSON.stringify(value, null, 2)}\n`;
  const tmpFile = `${targetPath}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmpFile, contents, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") {
      chmodSync(tmpFile, 0o600);
    }
    fsyncFileBestEffort(tmpFile);
    renameSync(tmpFile, targetPath);
  } catch (error) {
    rmSync(tmpFile, { force: true });
    throw error;
  }
}

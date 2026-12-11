import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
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
  "EISDIR",
]);

const PERMISSION_DENIED_CODES = new Set(["EPERM", "EACCES", "EROFS"]);
const HARDLINK_UNSUPPORTED_CODES = new Set(["EXDEV", "ENOTSUP", "EOPNOTSUPP"]);

export function getErrnoCode(error: unknown): string | undefined {
  if (error instanceof Error && "code" in error) {
    const code = (error as NodeJS.ErrnoException).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

export function isUnreadableError(error: unknown): boolean {
  const code = getErrnoCode(error);
  return code !== undefined && UNREADABLE_ERROR_CODES.has(code);
}

export function hardenExistingSecureFile(targetPath: string): void {
  if (process.platform === "win32") {
    return;
  }
  const dir = dirname(targetPath);
  try {
    if (existsSync(dir)) {
      chmodSync(dir, 0o700);
    }
  } catch (error) {
    const code = getErrnoCode(error);
    if (code === undefined || !PERMISSION_DENIED_CODES.has(code)) {
      throw error;
    }
  }

  const currentMode = statSync(targetPath).mode & 0o777;
  if (currentMode === 0o600) {
    return;
  }
  chmodSync(targetPath, 0o600);
  const verifiedMode = statSync(targetPath).mode & 0o777;
  if (verifiedMode !== 0o600) {
    throw new Error(
      `Failed to enforce 0600 permissions on ${targetPath} (mode 0${verifiedMode.toString(8)})`,
    );
  }
}

function ensureSecureParentDir(targetPath: string): void {
  const dir = dirname(targetPath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if (process.platform !== "win32") {
    try {
      chmodSync(dir, 0o700);
    } catch (error) {
      const code = getErrnoCode(error);
      if (code === undefined || !PERMISSION_DENIED_CODES.has(code)) {
        throw error;
      }
    }
  }
}

function writeAndSyncTempFile(targetPath: string, contents: string): string {
  const tmpFile = `${targetPath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  const fd = openSync(tmpFile, "wx", 0o600);
  try {
    writeFileSync(fd, contents, { encoding: "utf8" });
    if (process.platform !== "win32") {
      chmodSync(tmpFile, 0o600);
      const verifiedMode = statSync(tmpFile).mode & 0o777;
      if (verifiedMode !== 0o600) {
        throw new Error(
          `Failed to enforce 0600 permissions on ${tmpFile} (mode 0${verifiedMode.toString(8)})`,
        );
      }
    }
    fsyncSync(fd);
  } catch (error) {
    try {
      closeSync(fd);
    } catch {
      void 0;
    }
    rmSync(tmpFile, { force: true });
    throw error;
  }
  closeSync(fd);
  return tmpFile;
}

export function writeSecureJsonFile(targetPath: string, value: unknown): void {
  ensureSecureParentDir(targetPath);
  const contents = `${JSON.stringify(value, null, 2)}\n`;
  const tmpFile = writeAndSyncTempFile(targetPath, contents);
  try {
    renameSync(tmpFile, targetPath);
  } catch (error) {
    rmSync(tmpFile, { force: true });
    throw error;
  }
}

export function createExclusiveSecureJsonFile(
  targetPath: string,
  value: unknown,
): boolean {
  ensureSecureParentDir(targetPath);
  const contents = `${JSON.stringify(value, null, 2)}\n`;
  const tmpFile = writeAndSyncTempFile(targetPath, contents);
  try {
    linkSync(tmpFile, targetPath);
    return true;
  } catch (error) {
    const code = getErrnoCode(error);
    if (code === "EEXIST") {
      return false;
    }
    if (code !== undefined && HARDLINK_UNSUPPORTED_CODES.has(code)) {
      const payload = Buffer.from(contents, "utf8");
      let fd: number;
      try {
        fd = openSync(targetPath, "wx", 0o600);
      } catch (openError) {
        if (getErrnoCode(openError) === "EEXIST") {
          return false;
        }
        throw openError;
      }
      try {
        writeFileSync(fd, payload);
        if (process.platform !== "win32") {
          chmodSync(targetPath, 0o600);
          const verifiedMode = statSync(targetPath).mode & 0o777;
          if (verifiedMode !== 0o600) {
            throw new Error(
              `Failed to enforce 0600 permissions on ${targetPath} (mode 0${verifiedMode.toString(8)})`,
            );
          }
        }
        fsyncSync(fd);
      } catch (writeError) {
        try {
          closeSync(fd);
        } catch {
          void 0;
        }
        try {
          rmSync(targetPath, { force: true });
        } catch {
          void 0;
        }
        throw writeError;
      }
      closeSync(fd);
      return true;
    }
    throw error;
  } finally {
    rmSync(tmpFile, { force: true });
  }
}

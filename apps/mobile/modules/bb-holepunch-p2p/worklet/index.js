/* global Bare, BareKit */
const fs = require("fs");
const path = require("path");
const tcp = require("bare-tcp");
const crypto = require("crypto");
const b4a = require("b4a");
const c = require("compact-encoding");
const HyperDHT = require("hyperdht");
const Protomux = require("protomux");
const {
  EVT_WORKLET_FATAL,
  createWorkletEngine,
  encodeIpcFrame,
  publicErrorMessage,
} = require("./core");

const ipc = (typeof Bare !== "undefined" && Bare.IPC) || BareKit.IPC;

function emitFatal(code) {
  try {
    const payload = b4a.from(
      JSON.stringify({
        status: "error",
        code,
        message: publicErrorMessage(code),
        fatal: true,
      }),
      "utf8",
    );
    ipc.write(encodeIpcFrame(b4a, EVT_WORKLET_FATAL, 0, payload));
  } catch {
    void 0;
  }
}

if (typeof Bare !== "undefined" && typeof Bare.on === "function") {
  Bare.on("uncaughtException", () => {
    emitFatal("worklet_uncaught_exception");
  });
  Bare.on("unhandledRejection", () => {
    emitFatal("worklet_unhandled_rejection");
  });
}

try {
  const storageDir =
    typeof Bare !== "undefined" &&
    Array.isArray(Bare.argv) &&
    typeof Bare.argv[0] === "string" &&
    Bare.argv[0].trim().length > 0
      ? Bare.argv[0].trim()
      : null;

  if (storageDir === null) {
    throw new Error("Missing required Bare.argv[0] storage directory");
  }

  createWorkletEngine({
    ipc,
    storageDir,
    deps: {
      fs,
      path,
      net: tcp,
      crypto,
      b4a,
      c,
      HyperDHT,
      Protomux,
    },
  });
} catch {
  emitFatal("worklet_startup_failed");
}

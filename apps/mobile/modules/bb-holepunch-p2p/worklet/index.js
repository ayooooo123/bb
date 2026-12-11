/* global Bare, BareKit */
const fs = require("fs");
const path = require("path");
const net = require("net");
const crypto = require("crypto");
const b4a = require("b4a");
const c = require("compact-encoding");
const HyperDHT = require("hyperdht");
const Protomux = require("protomux");
const { createWorkletEngine } = require("./core");

const storageDir =
  typeof Bare !== "undefined" &&
  Array.isArray(Bare.argv) &&
  typeof Bare.argv[0] === "string"
    ? Bare.argv[0]
    : null;

const ipc = (typeof Bare !== "undefined" && Bare.IPC) || BareKit.IPC;

createWorkletEngine({
  ipc,
  storageDir,
  deps: {
    fs,
    path,
    net,
    crypto,
    b4a,
    c,
    HyperDHT,
    Protomux,
  },
});

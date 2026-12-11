---
name: holepunch-p2p
description: "Manage direct Holepunch HyperDHT P2P access, pair phones via bb-p2p:// URIs, and revoke paired devices with bb p2p."
---

# Holepunch P2P

The `bb--holepunch-p2p` plugin exposes this bb server to paired mobile devices over an encrypted Holepunch HyperDHT + Noise + Protomux tunnel without any cloud relay.

## Commands

- `bb p2p status [--json]` prints the P2P listener state (`running`, `starting`, `stopped`, or `error`), the server's persistent Ed25519 public key (base64url), the local loopback target, active peer count, paired device count, and active pairing window count.
- `bb p2p pair [--name <label>] [--ttl <seconds>] [--access-code <code>] [--json]` creates a single-use pairing token (10 minute default TTL) and prints a `bb-p2p://<serverPublicKey>?p=<secret>` URI (with `&c=<accessCode>` when sign-in is required or provided).
- `bb p2p devices [--all] [--json]` lists paired devices with their `deviceId`, label, peer public key, and pairing timestamp. Pass `--all` to include revoked devices.
- `bb p2p revoke <deviceId> [--json]` revokes a paired device, disconnects its active P2P session immediately, and rejects future reconnects at the HyperDHT firewall.

## Security model

- The HyperDHT firewall rejects every peer whose Ed25519 Noise key is not in the persisted allowlist, except during an open pairing window where the peer must redeem the single-use pairing secret on `bb/p2p-ctrl/v1` within 10 seconds before any TCP stream channel opens.
- Never share a generated `bb-p2p://` URI in public logs or chats: it grants one-time pairing access until redeemed or expired.
- Only run `bb p2p pair` or `bb p2p revoke` when the user asks.

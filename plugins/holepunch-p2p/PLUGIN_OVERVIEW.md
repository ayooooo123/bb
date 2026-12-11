Connect paired mobile devices directly to this bb server over Holepunch HyperDHT and Protomux with zero cloud servers or accounts.

## What you get

- **Mutual Ed25519 Noise key pinning.** Each server keeps a persistent Ed25519 keypair in its plugin storage directory. The HyperDHT firewall blocks unknown peers before any stream reaches the local bb server.
- **One-time QR pairing.** Settings → Holepunch P2P → **Pair Phone** (or `bb p2p pair`) generates a single-use `bb-p2p://` URI and QR code valid for 10 minutes by default.
- **Full HTTP and WebSocket multiplexing.** Paired devices tunnel HTTP requests, Range file downloads, realtime WebSockets, and terminal WebSockets over a single encrypted Noise+UDX connection.
- **Instant device revocation.** Revoking a paired device in Settings or with `bb p2p revoke <deviceId>` drops its active session immediately and blocks future reconnects at the firewall.

## CLI commands

- `bb p2p status [--json]` — show transport state, server public key, active connections, and target loopback address.
- `bb p2p pair [--name <label>] [--ttl <seconds>] [--access-code <code>] [--json]` — mint a one-time `bb-p2p://` pairing URI.
- `bb p2p devices [--all] [--json]` — list paired devices (pass `--all` to include revoked devices).
- `bb p2p revoke <deviceId> [--json]` — revoke a paired device and close its active session.

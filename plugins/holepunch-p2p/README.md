# holepunch-p2p (`bb--holepunch-p2p`)

Reach this bb server directly from paired mobile devices over Holepunch HyperDHT + Noise + Protomux with zero cloud relays.

## Commands

- `bb p2p status [--json]`
- `bb p2p pair [--name <label>] [--ttl <seconds>] [--access-code <code>] [--json]`
- `bb p2p devices [--all] [--json]`
- `bb p2p revoke <deviceId> [--json]`

## Tests

Run `pnpm exec turbo run test --filter=bb-plugin-bb--holepunch-p2p`.

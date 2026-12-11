# Fork Upstream Sync and Android Build Runbook

This runbook documents how to keep the Holepunch P2P decloud fork (`feat/holepunch-p2p-decloud`) synchronized with `upstream/main` (`get-bb/bb`), resolve merge conflicts safely, and build and verify the Android APK.

## Branch Layout

- `main`: Clean mirror of `upstream/main`. Never commit fork changes directly to `main`.
- `feat/holepunch-p2p-decloud`: Long-lived fork integration branch containing decloud guards, Holepunch P2P transport/plugin, Android BareKit module, and fork CI gates.
- `sync/upstream-<shortsha>`: Short-lived branch created from `feat/holepunch-p2p-decloud` to merge a verified `upstream/main` commit via PR.
- `feat/phase*`: Feature or hardening branches targeting `feat/holepunch-p2p-decloud`.

## Quick Gate Command

Run the fork static gates locally before committing or after resolving a merge:

```bash
pnpm run gate:holepunch
```

This executes:

1. `node scripts/check-decloud.mjs --check-patch-surface` (fail-closed cloud defaults, exact allowlisted URL inventory, and upstream patch-surface boundary).
2. `node scripts/check-repo-rules.mjs` (repository invariants and baseline checks).

## Upstream Sync Procedure

Ensure the `upstream` remote points to `https://github.com/get-bb/bb.git`:

```bash
git remote -v
# If missing:
git remote add upstream https://github.com/get-bb/bb.git
```

### 1. Read-Only Dry Run (`--check`)

Check how far behind `feat/holepunch-p2p-decloud` is and run a non-destructive conflict dry-run (`git merge-tree --write-tree` on Git 2.38+, or an isolated temporary detached worktree merge on older Git) without modifying the working tree or any branch or tracking ref (`--check` fetches into `FETCH_HEAD` only):

```bash
node scripts/sync-upstream.mjs --check
```

Optional flags:

- `--json`: Emit machine-readable JSON status.
- `--fail-on-conflict`: Exit with status `2` when conflicting files are predicted.
- `--no-fetch`: Inspect local remote-tracking refs without contacting the remote.

### 2. Clean Sync (`--apply`)

From a **clean working tree**, create `sync/upstream-<shortsha>` off `feat/holepunch-p2p-decloud`, merge `upstream/main`, run both mandatory static gates (`check-decloud.mjs --check-patch-surface` and `check-repo-rules.mjs`), and then fast-forward local `main` (when safe):

```bash
node scripts/sync-upstream.mjs --apply
```

Safety invariants enforced by `scripts/sync-upstream.mjs`:

- Strictly validates remote and branch names before calling `git` (rejects leading `-`, `:`, `..`, whitespace, and refspecs).
- Refuses to run on a dirty working tree (staged, unstaged, or untracked files) or during any in-progress git operation (`MERGE_HEAD`, `REBASE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `rebase-merge`, `rebase-apply`, `BISECT_LOG`).
- Refuses to overwrite a diverged local `main` and skips moving `main` if it is checked out in another worktree.
- Refuses to proceed if the merge dry-run detects conflicts, and rolls back cleanly (aborting any merge, restoring the prior checkout, deleting the sync branch, and leaving local `main` untouched) if a merge or mandatory gate fails.
- Both `check-decloud.mjs --check-patch-surface` and `check-repo-rules.mjs` are mandatory on `--apply` and cannot be bypassed.
- Never pushes or force-pushes any branch.

### 3. Manual Conflict Resolution (When `--check` Reports Conflicts)

If `--check` lists conflicting files:

1. Create the sync branch manually off `feat/holepunch-p2p-decloud`:

   ```bash
   git fetch upstream main
   short_sha=$(git rev-parse --short=9 upstream/main)
   git checkout -b "sync/upstream-${short_sha}" origin/feat/holepunch-p2p-decloud
   git merge --no-ff upstream/main
   ```

2. Resolve conflicts following the rules below.
3. Run the full gate and test verification before committing and opening a PR targeting `feat/holepunch-p2p-decloud`.

### 4. Conflict Resolution Rules

1. **Never touch upstream cloud apps.** Keep `apps/connect/`, `apps/telemetry/`, `apps/ai-gateway/`, `apps/web/`, and `apps/demo-server/` 100% identical to `upstream/main`. If a conflict ever touches those directories, take `upstream/main` verbatim (`git checkout --theirs <path>`).
2. **Respect the patch surface allowlist.** New fork code belongs in fork-owned directories (`packages/holepunch-p2p/`, `plugins/holepunch-p2p/`, `apps/mobile/modules/bb-holepunch-p2p/`, `apps/mobile/src/lib/p2p/`, `apps/server/test/decloud/`) or fork-owned files listed in `scripts/check-decloud.mjs`. Upstream files edited by the fork must stay minimal and listed in `config/bb-decloud-allowlist.json` (`patchSurfaceAllowlist`).
3. **Preserve every fail-closed decloud invariant.** After merging, verify that:
   - `DEFAULT_BB_TELEMETRY = false`, `DEFAULT_BB_TELEMETRY_URL = ""`, and `DEFAULT_BB_MARKETPLACE_URL = ""` remain unchanged in `packages/config/src/env-vars.ts`.
   - Built-in cloud plugins (`bb-account`, `bb-ai`, `connect`) keep `defaultEnabled: false` in `apps/server/src/services/plugins/builtin-registry.ts`.
   - `BB_ALLOW_UPSTREAM_AUTO_UPDATE`, `BB_ALLOW_UPSTREAM_VERSION_CHECK`, `BB_ALLOW_UPSTREAM_MOBILE_RELEASES`, and `BB_ALLOW_EXPO_PUSH` remain fail-closed unless explicitly set to `"1"`.
   - `apps/mobile/app.json` has no `expo.owner`, no `expo.extra.eas.projectId`, no `getbb.app` associated domains or Android intent filters, and keeps `android.usesCleartextTraffic: true`.
4. **Keep URL allowlist counts exact.** If upstream adds or removes a cloud URL literal in an active scan root, audit whether the runtime path is dead/opt-in-gated and update `config/bb-decloud-allowlist.json` only when justified.
5. **Keep privacy hygiene clean.** Never commit personal usernames, local home directory paths, or RFC 1918 LAN IP addresses into tracked files or commit messages.
6. **Never force-push.** Push `sync/upstream-<shortsha>` with `git push -u origin sync/upstream-<shortsha>` and open a PR into `feat/holepunch-p2p-decloud`. The `Holepunch P2P Fork Gate` workflow runs automatically on `push` and `pull_request` for `feat/holepunch-p2p-decloud`, `feat/phase*`, and `sync/*` branches (it intentionally omits `workflow_dispatch` because `main` mirrors `upstream/main`).

### 5. Post-Sync Verification Suite

Run these commands on your build host before opening the sync PR:

```bash
pnpm run gate:holepunch
node --test scripts/sync-upstream.test.mjs
pnpm exec turbo run lint typecheck \
  --filter=@bb/config \
  --filter=@bb/holepunch-p2p \
  --filter=bb-plugin-bb--holepunch-p2p \
  --filter=@bb/plugin-build \
  --filter=@bb/server \
  --filter=@bb/mobile
pnpm exec turbo run test --filter=@bb/holepunch-p2p
pnpm exec turbo run test --filter=bb-plugin-bb--holepunch-p2p
pnpm exec turbo run test --filter=@bb/plugin-build
pnpm exec turbo run test --filter=@bb/mobile -- src/lib/p2p src/lib/profiles/direct-pairing.test.ts
pnpm exec turbo run test --filter=@bb/server -- test/decloud test/services/plugins/builtin-registry.test.ts test/app/mobile-app-releases.test.ts test/system/app-version.test.ts
pnpm exec turbo run test --filter=bb-plugin-push-notifications
```

## Linux Build-Host Android APK Build

Build the Android `arm64-v8a` APK from a clean checkout on a Linux build host (with Node 22+, pnpm 12.26.0, JDK 17, and the Android SDK installed):

```bash
# 1. Clone or sync a clean checkout on the build host
mkdir -p ~/build/bb-android ~/artifacts
git clone --branch feat/holepunch-p2p-decloud --single-branch https://github.com/ayooooo123/bb.git ~/build/bb-android

# 2. Install workspace dependencies and build the arm64-v8a APK
cd ~/build/bb-android
export ANDROID_HOME="${ANDROID_HOME:-$HOME/Android/Sdk}"
pnpm install --frozen-lockfile
bash apps/mobile/scripts/build-android-dev.sh arm64-v8a

# 3. Stage the verified APK and SHA-256 sidecar
cp apps/mobile/build-output/bb-dev.apk ~/artifacts/bb-p2p-arm64.apk
sha256sum ~/artifacts/bb-p2p-arm64.apk > ~/artifacts/bb-p2p-arm64.apk.sha256

# 4. Clean up temporary checkout when finished
rm -rf ~/build/bb-android
```

The build script automatically runs `apps/mobile/modules/bb-holepunch-p2p/worklet/pack.mjs --abi arm64-v8a` (verifying the pinned `libbare-kit.so` SHA-256 and stripping any duplicate `libc++_shared.so`), runs `expo prebuild --platform android --no-install --clean`, and assembles the `arm64-v8a` APK.

## Physical Android Device Verification Checklist (Pixel 5a `arm64-v8a`)

Use debug/dev builds only on the dedicated test Pixel 5a and always pass an explicit `-s <serial>` target to `adb`:

- [ ] **Confirm device identity:** Run `adb devices -l` and confirm the Pixel 5a (`barbet`) serial before running any command.
- [ ] **Sideload staged APK:** Verify `sha256sum -c bb-p2p-arm64.apk.sha256`, then install with `adb -s <serial> install -r bb-p2p-arm64.apk`.
- [ ] **Launch cleanly:** Resolve the launcher activity via `adb -s <serial> shell cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER <pkg>` and start with `adb -s <serial> shell am start -n <pkg>/<activity>` (never use `adb shell monkey`).
- [ ] **Check server P2P status:** Run `bb p2p status` on the host running `bb` and confirm state is `running` with a valid server peer key.
- [ ] **Mint a one-time pairing offer:** Run `bb p2p pair --name "Pixel 5a"` and capture the generated `bb-p2p://...` URI / QR code.
- [ ] **Pair via Direct Mode on Pixel 5a:** Scan or paste the `bb-p2p://` URI in the mobile app and confirm the BareKit worklet establishes the Holepunch HyperDHT + Noise + Protomux tunnel without any cloud relay.
- [ ] **Verify core UX over P2P:** Confirm the WebView loads the bb workspace, HTTP API calls and WebSocket/realtime updates stay live across navigation, and cookies stay isolated per profile.
- [ ] **Verify token single-use & revocation:** Confirm replaying the consumed `bb-p2p://` URI is rejected, confirm `bb p2p devices` lists the Pixel 5a, and run `bb p2p revoke <deviceId>` to verify immediate disconnect and reconnect rejection.
- [ ] **Verify zero cloud egress:** Confirm the app and server make zero outbound requests to upstream cloud domains (`getbb.app`, `posthog.com`, `exp.host`) during pairing and normal usage.

#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_UPSTREAM_REMOTE = "upstream";
const DEFAULT_UPSTREAM_BRANCH = "main";
const DEFAULT_FORK_BRANCH = "feat/holepunch-p2p-decloud";
const DEFAULT_MAIN_BRANCH = "main";

const UNTOUCHED_CLOUD_APPS = [
  "apps/connect/",
  "apps/telemetry/",
  "apps/ai-gateway/",
  "apps/web/",
  "apps/demo-server/",
];

const IN_PROGRESS_GIT_SENTINELS = [
  "MERGE_HEAD",
  "REBASE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_LOG",
];

function normalizePath(filePath) {
  return filePath.split("\\").join("/");
}

function runGitCapture(root, args) {
  const result = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error ?? null,
  };
}

function runGitStrict(root, args) {
  const result = runGitCapture(root, args);
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout).trim();
    throw new Error(
      `git ${args.join(" ")} failed (exit ${result.status})${detail ? `: ${detail}` : ""}`,
    );
  }
  return result.stdout;
}

function tryResolveCommit(root, ref) {
  const result = runGitCapture(root, [
    "rev-parse",
    "--verify",
    "--quiet",
    `${ref}^{commit}`,
  ]);
  if (result.status !== 0) {
    return null;
  }
  const sha = result.stdout.trim();
  return sha.length > 0 ? sha : null;
}

function resolveForkRef(root, forkBranch) {
  const directSha = tryResolveCommit(root, forkBranch);
  if (directSha !== null) {
    return { ref: forkBranch, sha: directSha };
  }
  if (!forkBranch.startsWith("origin/") && !forkBranch.startsWith("refs/")) {
    const remoteRef = `origin/${forkBranch}`;
    const remoteSha = tryResolveCommit(root, remoteRef);
    if (remoteSha !== null) {
      return { ref: remoteRef, sha: remoteSha };
    }
  }
  throw new Error(
    `Could not resolve fork branch "${forkBranch}" (also tried "origin/${forkBranch}").`,
  );
}

function getWorktreeDirtyEntries(root) {
  const raw = runGitStrict(root, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
  ]);
  const entries = [];
  const tokens = raw.split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const status = token.slice(0, 2);
    const filePath = normalizePath(token.slice(3));
    entries.push({ status, path: filePath });
    if (status.includes("R") || status.includes("C")) {
      i += 1;
    }
  }
  return entries;
}

function findInProgressOperation(root) {
  for (const sentinel of IN_PROGRESS_GIT_SENTINELS) {
    const gitPath = runGitStrict(root, [
      "rev-parse",
      "--git-path",
      sentinel,
    ]).trim();
    const resolved = path.isAbsolute(gitPath)
      ? gitPath
      : path.join(root, gitPath);
    if (existsSync(resolved)) {
      return sentinel;
    }
  }
  return null;
}

function listCheckedOutBranches(root) {
  const raw = runGitStrict(root, ["worktree", "list", "--porcelain"]);
  const map = new Map();
  let currentPath = null;
  for (const line of raw.split("\n")) {
    if (line.startsWith("worktree ")) {
      const wtPath = line.slice("worktree ".length).trim();
      currentPath = existsSync(wtPath)
        ? realpathSync(wtPath)
        : path.resolve(wtPath);
    } else if (line.startsWith("branch ") && currentPath !== null) {
      const ref = line.slice("branch ".length).trim();
      map.set(ref, currentPath);
    } else if (line.trim() === "") {
      currentPath = null;
    }
  }
  return map;
}

export function parseWriteTreeConflicts(stdout) {
  const tokens = stdout.split("\0");
  if (tokens.length <= 1) {
    return [];
  }
  const files = new Set();
  for (let i = 1; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (entry === "") {
      break;
    }
    files.add(normalizePath(entry));
  }
  return [...files].sort();
}

export function parseLegacyMergeTreeOutput(stdout) {
  const conflicts = new Set();
  const lines = stdout.split("\n");
  let currentHeader = "";
  let currentPaths = [];
  let sectionHasConflict = false;

  const flushSection = () => {
    if (!sectionHasConflict) return;
    for (const filePath of currentPaths) {
      conflicts.add(normalizePath(filePath));
    }
  };

  for (const line of lines) {
    if (
      line.length > 0 &&
      !line.startsWith(" ") &&
      !line.startsWith("+") &&
      !line.startsWith("-") &&
      !line.startsWith("@")
    ) {
      flushSection();
      currentHeader = line.trim();
      currentPaths = [];
      sectionHasConflict =
        currentHeader === "added in both" ||
        currentHeader === "removed in local" ||
        currentHeader === "removed in remote";
      continue;
    }
    const metaMatch = line.match(
      /^\s+(?:base|our|their|result)\s+\d{6}\s+[0-9a-f]{40,64}\s+(.+)$/u,
    );
    if (metaMatch) {
      const candidate = metaMatch[1].trim();
      if (candidate.length > 0 && !currentPaths.includes(candidate)) {
        currentPaths.push(candidate);
      }
      continue;
    }
    if (/^[+ ]?<{7}\s/u.test(line)) {
      sectionHasConflict = true;
    }
  }
  flushSection();
  return [...conflicts].sort();
}

function dryRunMerge(root, mergeBase, forkSha, upstreamSha) {
  const modern = runGitCapture(root, [
    "merge-tree",
    "--write-tree",
    "--name-only",
    "--no-messages",
    "-z",
    forkSha,
    upstreamSha,
  ]);

  if (modern.error) {
    throw modern.error;
  }

  if (modern.status === 0) {
    const treeOid = modern.stdout.split("\0")[0]?.trim() ?? "";
    return {
      method: "merge-tree-write-tree",
      hasConflicts: false,
      conflicts: [],
      treeOid,
    };
  }

  if (modern.status === 1) {
    const treeOid = modern.stdout.split("\0")[0]?.trim() ?? "";
    const conflicts = parseWriteTreeConflicts(modern.stdout);
    return {
      method: "merge-tree-write-tree",
      hasConflicts: true,
      conflicts,
      treeOid,
    };
  }

  const stderrLower = modern.stderr.toLowerCase();
  if (
    modern.status === 129 &&
    (stderrLower.includes("unknown option") ||
      stderrLower.includes("usage: git merge-tree"))
  ) {
    const legacy = runGitCapture(root, [
      "merge-tree",
      mergeBase,
      forkSha,
      upstreamSha,
    ]);
    if (legacy.error) {
      throw legacy.error;
    }
    if (legacy.status !== 0) {
      throw new Error(
        `Legacy git merge-tree failed (exit ${legacy.status}): ${legacy.stderr.trim()}`,
      );
    }
    const conflicts = parseLegacyMergeTreeOutput(legacy.stdout);
    return {
      method: "merge-tree-legacy",
      hasConflicts: conflicts.length > 0,
      conflicts,
      treeOid: null,
    };
  }

  throw new Error(
    `git merge-tree --write-tree failed (exit ${modern.status}): ${(modern.stderr || modern.stdout).trim()}`,
  );
}

function fetchUpstream(root, remote, branch) {
  const remoteCheck = runGitCapture(root, ["remote", "get-url", remote]);
  if (remoteCheck.status !== 0) {
    throw new Error(
      `Git remote "${remote}" is not configured. Add it with: git remote add ${remote} https://github.com/get-bb/bb.git`,
    );
  }
  runGitStrict(root, ["fetch", "--no-tags", remote, branch]);
}

function computeStatus(root, options) {
  const upstreamRef = `${options.upstreamRemote}/${options.upstreamBranch}`;
  if (!options.noFetch) {
    fetchUpstream(root, options.upstreamRemote, options.upstreamBranch);
  }

  const upstreamSha = tryResolveCommit(root, upstreamRef);
  if (upstreamSha === null) {
    throw new Error(
      `Could not resolve upstream ref "${upstreamRef}". Run with fetch enabled or verify the remote branch exists.`,
    );
  }

  const fork = resolveForkRef(root, options.forkBranch);
  const upstreamShortSha = runGitStrict(root, [
    "rev-parse",
    "--short=9",
    upstreamSha,
  ]).trim();
  const forkShortSha = runGitStrict(root, [
    "rev-parse",
    "--short=9",
    fork.sha,
  ]).trim();
  const mergeBase = runGitStrict(root, [
    "merge-base",
    fork.sha,
    upstreamSha,
  ]).trim();

  const countsRaw = runGitStrict(root, [
    "rev-list",
    "--left-right",
    "--count",
    `${fork.sha}...${upstreamSha}`,
  ]).trim();
  const [aheadText, behindText] = countsRaw.split(/\s+/u);
  const ahead = Number.parseInt(aheadText ?? "0", 10);
  const behind = Number.parseInt(behindText ?? "0", 10);

  if (behind === 0) {
    return {
      status: "up-to-date",
      upstreamRef,
      upstreamSha,
      upstreamShortSha,
      forkRef: fork.ref,
      forkSha: fork.sha,
      forkShortSha,
      mergeBase,
      ahead,
      behind,
      hasConflicts: false,
      conflicts: [],
      untouchedCloudConflicts: [],
      dryRunMethod: "skipped-up-to-date",
    };
  }

  const dryRun = dryRunMerge(root, mergeBase, fork.sha, upstreamSha);
  const untouchedCloudConflicts = dryRun.conflicts.filter((filePath) =>
    UNTOUCHED_CLOUD_APPS.some((prefix) => filePath.startsWith(prefix)),
  );

  return {
    status: dryRun.hasConflicts ? "conflicts" : "clean",
    upstreamRef,
    upstreamSha,
    upstreamShortSha,
    forkRef: fork.ref,
    forkSha: fork.sha,
    forkShortSha,
    mergeBase,
    ahead,
    behind,
    hasConflicts: dryRun.hasConflicts,
    conflicts: dryRun.conflicts,
    untouchedCloudConflicts,
    dryRunMethod: dryRun.method,
  };
}

function fastForwardLocalMain(root, mainBranch, upstreamSha) {
  const mainRef = `refs/heads/${mainBranch}`;
  const localMainSha = tryResolveCommit(root, mainRef);
  if (localMainSha === null) {
    return { action: "skipped-missing", previousSha: null, nextSha: null };
  }
  if (localMainSha === upstreamSha) {
    return {
      action: "already-up-to-date",
      previousSha: localMainSha,
      nextSha: upstreamSha,
    };
  }

  const ancestorCheck = runGitCapture(root, [
    "merge-base",
    "--is-ancestor",
    localMainSha,
    upstreamSha,
  ]);
  if (ancestorCheck.status !== 0) {
    throw new Error(
      `Local "${mainBranch}" (${localMainSha.slice(0, 9)}) has diverged from upstream (${upstreamSha.slice(0, 9)}); refusing to overwrite local "${mainBranch}".`,
    );
  }

  const checkedOut = listCheckedOutBranches(root);
  const checkedOutWorktree = checkedOut.get(mainRef);
  const resolvedRoot = existsSync(root)
    ? realpathSync(root)
    : path.resolve(root);

  if (checkedOutWorktree === undefined) {
    runGitStrict(root, ["update-ref", mainRef, upstreamSha, localMainSha]);
    return {
      action: "fast-forwarded",
      previousSha: localMainSha,
      nextSha: upstreamSha,
    };
  }

  if (checkedOutWorktree === resolvedRoot) {
    runGitStrict(root, ["merge", "--ff-only", upstreamSha]);
    return {
      action: "fast-forwarded",
      previousSha: localMainSha,
      nextSha: upstreamSha,
    };
  }

  return {
    action: "skipped-other-worktree",
    previousSha: localMainSha,
    nextSha: upstreamSha,
    worktree: checkedOutWorktree,
  };
}

function runVerificationGate(root, scriptRelPath, extraArgs) {
  const fullPath = path.join(root, scriptRelPath);
  if (!existsSync(fullPath)) {
    throw new Error(`Required verification script not found: ${scriptRelPath}`);
  }
  const result = spawnSync(process.execPath, [fullPath, ...extraArgs], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    script: scriptRelPath,
    args: extraArgs,
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function getCurrentCheckoutTarget(root) {
  const branchResult = runGitCapture(root, [
    "symbolic-ref",
    "--quiet",
    "--short",
    "HEAD",
  ]);
  if (branchResult.status === 0 && branchResult.stdout.trim().length > 0) {
    return { type: "branch", ref: branchResult.stdout.trim() };
  }
  const sha = runGitStrict(root, ["rev-parse", "HEAD"]).trim();
  return { type: "detached", ref: sha };
}

function restoreCheckoutTarget(root, target) {
  if (target.type === "branch") {
    runGitCapture(root, ["checkout", target.ref]);
  } else {
    runGitCapture(root, ["checkout", "--detach", target.ref]);
  }
}

export function checkUpstreamSync(root, options = {}) {
  const resolvedOptions = {
    upstreamRemote: options.upstreamRemote ?? DEFAULT_UPSTREAM_REMOTE,
    upstreamBranch: options.upstreamBranch ?? DEFAULT_UPSTREAM_BRANCH,
    forkBranch: options.forkBranch ?? DEFAULT_FORK_BRANCH,
    noFetch: options.noFetch ?? false,
  };
  return computeStatus(root, resolvedOptions);
}

export function applyUpstreamSync(root, options = {}) {
  const resolvedOptions = {
    upstreamRemote: options.upstreamRemote ?? DEFAULT_UPSTREAM_REMOTE,
    upstreamBranch: options.upstreamBranch ?? DEFAULT_UPSTREAM_BRANCH,
    forkBranch: options.forkBranch ?? DEFAULT_FORK_BRANCH,
    mainBranch: options.mainBranch ?? DEFAULT_MAIN_BRANCH,
    noFetch: options.noFetch ?? false,
    skipGates: options.skipGates ?? false,
  };

  const dirtyEntries = getWorktreeDirtyEntries(root);
  if (dirtyEntries.length > 0) {
    const preview = dirtyEntries
      .slice(0, 10)
      .map((entry) => `${entry.status} ${entry.path}`)
      .join(", ");
    throw new Error(
      `Refusing --apply on a dirty working tree (${dirtyEntries.length} change(s): ${preview}). Commit, stash, or clean your worktree first.`,
    );
  }

  const inProgress = findInProgressOperation(root);
  if (inProgress !== null) {
    throw new Error(
      `Refusing --apply while a git operation is in progress (${inProgress} exists). Resolve or abort it first.`,
    );
  }

  const status = computeStatus(root, resolvedOptions);
  const mainResult = fastForwardLocalMain(
    root,
    resolvedOptions.mainBranch,
    status.upstreamSha,
  );

  if (status.behind === 0) {
    return {
      ...status,
      applied: false,
      syncBranch: null,
      mainFastForward: mainResult,
      gates: [],
    };
  }

  if (status.hasConflicts) {
    const conflictList = status.conflicts.join(", ");
    throw new Error(
      `Refusing --apply because merging ${status.upstreamRef} (${status.upstreamShortSha}) into ${status.forkRef} has ${status.conflicts.length} conflicting file(s): ${conflictList}. Resolve conflicts manually in a dedicated sync branch.`,
    );
  }

  const syncBranch = `sync/upstream-${status.upstreamShortSha}`;
  if (tryResolveCommit(root, `refs/heads/${syncBranch}`) !== null) {
    throw new Error(
      `Sync branch "${syncBranch}" already exists. Delete or inspect it before re-running --apply.`,
    );
  }

  const previousCheckout = getCurrentCheckoutTarget(root);
  runGitStrict(root, ["checkout", "-b", syncBranch, status.forkSha]);

  const mergeResult = runGitCapture(root, [
    "merge",
    "--no-ff",
    "--no-edit",
    "-m",
    `chore(sync): merge ${status.upstreamRef} (${status.upstreamShortSha})`,
    status.upstreamSha,
  ]);
  const unmerged = runGitStrict(root, ["ls-files", "--unmerged"]).trim();
  if (mergeResult.status !== 0 || unmerged.length > 0) {
    runGitCapture(root, ["merge", "--abort"]);
    restoreCheckoutTarget(root, previousCheckout);
    runGitCapture(root, ["branch", "-D", syncBranch]);
    const detail = (mergeResult.stderr || mergeResult.stdout).trim();
    throw new Error(
      `Merge failed with unresolved conflicts and was aborted cleanly${detail ? `: ${detail}` : ""}`,
    );
  }

  const gates = [];
  if (!resolvedOptions.skipGates) {
    gates.push(
      runVerificationGate(root, "scripts/check-decloud.mjs", [
        "--check-patch-surface",
        "--base",
        status.upstreamSha,
      ]),
    );
    gates.push(runVerificationGate(root, "scripts/check-repo-rules.mjs", []));
  }

  const failedGates = gates.filter((gate) => gate.status !== 0);
  return {
    ...status,
    applied: true,
    syncBranch,
    mergeCommitSha: runGitStrict(root, ["rev-parse", "HEAD"]).trim(),
    mainFastForward: mainResult,
    gates,
    gatesPassed: failedGates.length === 0,
  };
}

function formatCheckReport(result) {
  const lines = [
    `Upstream sync check (${result.forkRef} @ ${result.forkShortSha} vs ${result.upstreamRef} @ ${result.upstreamShortSha}):`,
    `  status: ${result.status}`,
    `  merge-base: ${result.mergeBase.slice(0, 9)}`,
    `  fork ahead: ${result.ahead} commit(s)`,
    `  fork behind: ${result.behind} commit(s)`,
    `  dry-run method: ${result.dryRunMethod}`,
  ];
  if (result.conflicts.length > 0) {
    lines.push(`  conflicting files (${result.conflicts.length}):`);
    for (const filePath of result.conflicts) {
      lines.push(`    - ${filePath}`);
    }
  } else if (result.behind > 0) {
    lines.push("  conflicting files: 0 (clean merge predicted)");
  }
  if (result.untouchedCloudConflicts.length > 0) {
    lines.push(
      `  WARNING: conflicts intersect untouched cloud app paths: ${result.untouchedCloudConflicts.join(", ")}`,
    );
  }
  return lines.join("\n");
}

function formatApplyReport(result) {
  const lines = [
    `Upstream sync apply (${result.forkRef} @ ${result.forkShortSha} <- ${result.upstreamRef} @ ${result.upstreamShortSha}):`,
    `  local main: ${result.mainFastForward.action}`,
  ];
  if (result.mainFastForward.action === "skipped-other-worktree") {
    lines.push(
      "  note: local main is checked out in another worktree; update it there with git merge --ff-only upstream/main",
    );
  }
  if (!result.applied) {
    lines.push("  result: fork branch is already up to date with upstream.");
    return lines.join("\n");
  }
  lines.push(`  sync branch: ${result.syncBranch}`);
  lines.push(`  merge commit: ${result.mergeCommitSha.slice(0, 9)}`);
  for (const gate of result.gates) {
    const label = `${gate.script} ${gate.args.join(" ")}`.trim();
    lines.push(`  gate [${gate.status === 0 ? "PASS" : "FAIL"}]: ${label}`);
    const output = (gate.stderr || gate.stdout).trim();
    if (output) {
      for (const line of output.split("\n")) {
        lines.push(`    ${line}`);
      }
    }
  }
  if (result.gatesPassed) {
    lines.push("  next steps (never force-push):");
    lines.push(`    git push -u origin ${result.syncBranch}`);
    lines.push(
      `    gh pr create --base ${result.forkRef.replace(/^origin\//u, "")} --head ${result.syncBranch}`,
    );
  }
  return lines.join("\n");
}

function printUsage() {
  console.log(
    [
      "Usage: node scripts/sync-upstream.mjs (--check | --apply) [options]",
      "",
      "Modes (choose one):",
      "  --check                    Read-only sync status and non-destructive merge-tree conflict dry-run",
      "  --apply                    Fast-forward local main if clean, create sync/upstream-<sha> off fork, merge, and run gates",
      "",
      "Options:",
      "  --upstream-remote <name>   Upstream remote name (default: upstream)",
      "  --upstream-branch <name>   Upstream branch name (default: main)",
      "  --fork-branch <ref>        Fork integration branch (default: feat/holepunch-p2p-decloud)",
      "  --main-branch <name>       Local upstream mirror branch (default: main)",
      "  --no-fetch                 Skip git fetch and use local refs",
      "  --fail-on-conflict         With --check, exit 2 when conflicts are detected",
      "  --skip-gates               With --apply, skip post-merge decloud and repo-rule gates",
      "  --json                     Print machine-readable JSON output",
      "  --root <path>              Repository root override",
      "  -h, --help                 Show this help",
    ].join("\n"),
  );
}

export function parseArgs(argv) {
  const options = {
    mode: null,
    upstreamRemote: DEFAULT_UPSTREAM_REMOTE,
    upstreamBranch: DEFAULT_UPSTREAM_BRANCH,
    forkBranch: DEFAULT_FORK_BRANCH,
    mainBranch: DEFAULT_MAIN_BRANCH,
    noFetch: false,
    failOnConflict: false,
    skipGates: false,
    json: false,
    root: undefined,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      options.help = true;
      continue;
    }
    if (arg === "--check") {
      if (options.mode && options.mode !== "check") {
        throw new Error("Cannot combine --check and --apply.");
      }
      options.mode = "check";
      continue;
    }
    if (arg === "--apply") {
      if (options.mode && options.mode !== "apply") {
        throw new Error("Cannot combine --check and --apply.");
      }
      options.mode = "apply";
      continue;
    }
    if (arg === "--no-fetch") {
      options.noFetch = true;
      continue;
    }
    if (arg === "--fail-on-conflict") {
      options.failOnConflict = true;
      continue;
    }
    if (arg === "--skip-gates") {
      options.skipGates = true;
      continue;
    }
    if (arg === "--json") {
      options.json = true;
      continue;
    }
    const readValue = (flag) => {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error(`${flag} requires a value.`);
      }
      i += 1;
      return value;
    };
    if (arg === "--upstream-remote") {
      options.upstreamRemote = readValue(arg);
      continue;
    }
    if (arg === "--upstream-branch") {
      options.upstreamBranch = readValue(arg);
      continue;
    }
    if (arg === "--fork-branch") {
      options.forkBranch = readValue(arg);
      continue;
    }
    if (arg === "--main-branch") {
      options.mainBranch = readValue(arg);
      continue;
    }
    if (arg === "--root") {
      options.root = readValue(arg);
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }

  return options;
}

export function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }

  if (options.help) {
    printUsage();
    return 0;
  }

  if (options.mode === null) {
    console.error("Specify either --check or --apply (use --help for usage).");
    return 1;
  }

  const root =
    options.root ??
    process.env.BB_SYNC_ROOT ??
    fileURLToPath(new URL("..", import.meta.url));

  try {
    if (options.mode === "check") {
      const result = checkUpstreamSync(root, options);
      if (options.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(formatCheckReport(result));
      }
      if (options.failOnConflict && result.hasConflicts) {
        return 2;
      }
      return 0;
    }

    const result = applyUpstreamSync(root, options);
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(formatApplyReport(result));
    }
    if (result.applied && !result.gatesPassed) {
      return 1;
    }
    return 0;
  } catch (error) {
    console.error(
      `Upstream sync failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.exitCode = main();
}

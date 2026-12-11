#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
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
  "rebase-merge",
  "rebase-apply",
  "BISECT_LOG",
];

const COMMIT_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
const REMOTE_NAME_RE = /^[A-Za-z0-9._-]+$/u;
const FORBIDDEN_REF_CHARS = new Set([":", "~", "^", "?", "*", "[", "\\"]);

function hasForbiddenRefChar(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
    const ch = value[i];
    if (/\s/u.test(ch) || FORBIDDEN_REF_CHARS.has(ch)) {
      return true;
    }
  }
  return false;
}

function normalizePath(filePath) {
  return filePath.split("\\").join("/");
}

export function validateRemoteName(name) {
  if (typeof name !== "string" || name.length === 0) {
    throw new Error("Remote name must be a non-empty string.");
  }
  if (
    name.startsWith("-") ||
    name === "." ||
    name === ".." ||
    name.includes("..") ||
    !REMOTE_NAME_RE.test(name)
  ) {
    throw new Error(
      `Invalid git remote name "${name}": must contain only letters, digits, ".", "_", or "-" and must not start with "-" or contain "..".`,
    );
  }
  return name;
}

export function validateBranchName(name, label = "branch") {
  if (typeof name !== "string" || name.length === 0) {
    throw new Error(`Invalid ${label} name: must be a non-empty string.`);
  }
  if (
    name.startsWith("-") ||
    name.startsWith("/") ||
    name.endsWith("/") ||
    name.endsWith(".") ||
    name.startsWith("refs/") ||
    name.includes("..") ||
    name.includes("//") ||
    name.includes("@{") ||
    name === "@" ||
    hasForbiddenRefChar(name)
  ) {
    throw new Error(
      `Invalid ${label} name "${name}": refspecs, leading "-", "..", whitespace, and git metacharacters are not allowed.`,
    );
  }
  for (const segment of name.split("/")) {
    if (
      segment.length === 0 ||
      segment.startsWith(".") ||
      segment.endsWith(".lock")
    ) {
      throw new Error(
        `Invalid ${label} name "${name}": branch path segments must not be empty, start with ".", or end with ".lock".`,
      );
    }
  }
  return name;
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

function tryResolveCommitOid(root, ref) {
  const result = runGitCapture(root, [
    "rev-parse",
    "--verify",
    "--quiet",
    `${ref}^{commit}`,
  ]);
  if (result.status !== 0) {
    return null;
  }
  const oid = result.stdout.trim();
  return COMMIT_OID_RE.test(oid) ? oid : null;
}

function resolveCommitOidStrict(root, ref, description) {
  const oid = tryResolveCommitOid(root, ref);
  if (oid === null) {
    throw new Error(
      `Could not resolve ${description} ("${ref}") to an exact commit OID.`,
    );
  }
  return oid;
}

function resolveForkRef(root, forkBranch) {
  validateBranchName(forkBranch, "fork branch");
  const localRef = `refs/heads/${forkBranch}`;
  const localSha = tryResolveCommitOid(root, localRef);
  if (localSha !== null) {
    return { ref: forkBranch, sha: localSha };
  }
  if (forkBranch.startsWith("origin/")) {
    const remoteRef = `refs/remotes/${forkBranch}`;
    const remoteSha = tryResolveCommitOid(root, remoteRef);
    if (remoteSha !== null) {
      return { ref: forkBranch, sha: remoteSha };
    }
  } else {
    const originRef = `refs/remotes/origin/${forkBranch}`;
    const originSha = tryResolveCommitOid(root, originRef);
    if (originSha !== null) {
      return { ref: `origin/${forkBranch}`, sha: originSha };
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

function resolveGitPath(root, sentinel) {
  const gitPath = runGitStrict(root, [
    "rev-parse",
    "--git-path",
    sentinel,
  ]).trim();
  return path.isAbsolute(gitPath) ? gitPath : path.join(root, gitPath);
}

export function findInProgressOperation(root) {
  for (const sentinel of IN_PROGRESS_GIT_SENTINELS) {
    if (existsSync(resolveGitPath(root, sentinel))) {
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

function collectUnmergedPaths(worktreeDir) {
  const conflicts = new Set();
  const diffRes = runGitCapture(worktreeDir, [
    "diff",
    "--name-only",
    "--diff-filter=U",
    "-z",
  ]);
  if (diffRes.status === 0) {
    for (const token of diffRes.stdout.split("\0")) {
      if (token) {
        conflicts.add(normalizePath(token));
      }
    }
  }
  const unmergedRes = runGitCapture(worktreeDir, [
    "ls-files",
    "--unmerged",
    "-z",
  ]);
  if (unmergedRes.status === 0) {
    for (const token of unmergedRes.stdout.split("\0")) {
      const tabIdx = token.indexOf("\t");
      if (tabIdx >= 0) {
        const filePath = token.slice(tabIdx + 1);
        if (filePath) {
          conflicts.add(normalizePath(filePath));
        }
      }
    }
  }
  return [...conflicts].sort();
}

export function dryRunMergeWithWorktree(root, forkSha, upstreamSha) {
  const tmpParent = realpathSync(
    mkdtempSync(path.join(tmpdir(), "bb-sync-dryrun-")),
  );
  const tmpDir = path.join(tmpParent, "wt");
  let worktreeAdded = false;
  let primaryError = null;
  let result = null;

  try {
    runGitStrict(root, [
      "worktree",
      "add",
      "--detach",
      "--quiet",
      tmpDir,
      forkSha,
    ]);
    worktreeAdded = true;

    const merge = runGitCapture(tmpDir, [
      "-c",
      "user.name=sync-upstream-dry-run",
      "-c",
      "user.email=sync-upstream-dry-run@example.invalid",
      "merge",
      "--no-commit",
      "--no-ff",
      "--no-edit",
      upstreamSha,
    ]);
    if (merge.error) {
      throw merge.error;
    }
    if (merge.status === 0) {
      result = {
        method: "worktree-merge",
        hasConflicts: false,
        conflicts: [],
        treeOid: null,
      };
    } else {
      const conflicts = collectUnmergedPaths(tmpDir);
      if (conflicts.length === 0) {
        const detail = (merge.stderr || merge.stdout).trim();
        throw new Error(
          `Isolated worktree merge dry-run failed without unmerged paths (exit ${merge.status})${detail ? `: ${detail}` : ""}`,
        );
      }
      result = {
        method: "worktree-merge",
        hasConflicts: true,
        conflicts,
        treeOid: null,
      };
    }
  } catch (error) {
    primaryError = error instanceof Error ? error : new Error(String(error));
  } finally {
    const cleanupErrors = [];
    if (worktreeAdded) {
      try {
        if (existsSync(resolveGitPath(tmpDir, "MERGE_HEAD"))) {
          const abortRes = runGitCapture(tmpDir, ["merge", "--abort"]);
          if (abortRes.status !== 0) {
            cleanupErrors.push(
              `git merge --abort failed (exit ${abortRes.status}): ${(abortRes.stderr || abortRes.stdout).trim()}`,
            );
          }
        }
      } catch (error) {
        cleanupErrors.push(
          error instanceof Error ? error.message : String(error),
        );
      }

      const removeRes = runGitCapture(root, [
        "worktree",
        "remove",
        "--force",
        tmpDir,
      ]);
      if (removeRes.status !== 0) {
        cleanupErrors.push(
          `git worktree remove --force failed (exit ${removeRes.status}): ${(removeRes.stderr || removeRes.stdout).trim()}`,
        );
      }
    }

    if (existsSync(tmpParent)) {
      try {
        rmSync(tmpParent, { recursive: true, force: true });
      } catch (error) {
        cleanupErrors.push(
          `Failed to remove ${tmpParent}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (cleanupErrors.length > 0) {
      const cleanupMsg = `Temporary dry-run worktree cleanup failed: ${cleanupErrors.join("; ")}`;
      if (primaryError !== null) {
        primaryError = new Error(`${primaryError.message}; ${cleanupMsg}`);
      } else {
        primaryError = new Error(cleanupMsg);
      }
    }
  }

  if (primaryError !== null) {
    throw primaryError;
  }
  return result;
}

function dryRunMerge(root, forkSha, upstreamSha, strategy = "auto") {
  if (strategy === "worktree") {
    return dryRunMergeWithWorktree(root, forkSha, upstreamSha);
  }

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
    return dryRunMergeWithWorktree(root, forkSha, upstreamSha);
  }

  throw new Error(
    `git merge-tree --write-tree failed (exit ${modern.status}): ${(modern.stderr || modern.stdout).trim()}`,
  );
}

function ensureRemoteConfigured(root, remote) {
  const remoteCheck = runGitCapture(root, ["remote", "get-url", "--", remote]);
  if (remoteCheck.status !== 0) {
    throw new Error(
      `Git remote "${remote}" is not configured. Add it with: git remote add ${remote} https://github.com/get-bb/bb.git`,
    );
  }
}

function resolveUpstreamSha(root, options, mode) {
  const remote = validateRemoteName(options.upstreamRemote);
  const branch = validateBranchName(options.upstreamBranch, "upstream branch");
  const upstreamRef = `${remote}/${branch}`;

  ensureRemoteConfigured(root, remote);

  if (options.noFetch) {
    const sha = resolveCommitOidStrict(
      root,
      `refs/remotes/${remote}/${branch}`,
      `upstream tracking ref "${upstreamRef}"`,
    );
    return { upstreamRef, upstreamSha: sha };
  }

  if (mode === "check") {
    runGitStrict(root, [
      "fetch",
      "--no-tags",
      "--refmap=",
      "--",
      remote,
      `refs/heads/${branch}`,
    ]);
    const sha = resolveCommitOidStrict(
      root,
      "FETCH_HEAD",
      `fetched upstream ref "${upstreamRef}"`,
    );
    return { upstreamRef, upstreamSha: sha };
  }

  runGitStrict(root, [
    "fetch",
    "--no-tags",
    "--",
    remote,
    `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`,
  ]);
  const sha = resolveCommitOidStrict(
    root,
    `refs/remotes/${remote}/${branch}`,
    `fetched upstream tracking ref "${upstreamRef}"`,
  );
  return { upstreamRef, upstreamSha: sha };
}

function computeStatus(root, options, mode) {
  const { upstreamRef, upstreamSha } = resolveUpstreamSha(root, options, mode);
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
  const mergeBase = resolveCommitOidStrict(
    root,
    runGitStrict(root, ["merge-base", fork.sha, upstreamSha]).trim(),
    "merge-base",
  );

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

  const dryRun = dryRunMerge(
    root,
    fork.sha,
    upstreamSha,
    options.dryRunStrategy ?? "auto",
  );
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

function inspectLocalMainPlan(root, mainBranch, upstreamSha) {
  validateBranchName(mainBranch, "main branch");
  const mainRef = `refs/heads/${mainBranch}`;
  const localMainSha = tryResolveCommitOid(root, mainRef);
  if (localMainSha === null) {
    return {
      action: "skipped-missing",
      mainRef,
      previousSha: null,
      nextSha: null,
      worktree: null,
    };
  }
  if (localMainSha === upstreamSha) {
    return {
      action: "already-up-to-date",
      mainRef,
      previousSha: localMainSha,
      nextSha: upstreamSha,
      worktree: null,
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
    return {
      action: "fast-forward-ref",
      mainRef,
      previousSha: localMainSha,
      nextSha: upstreamSha,
      worktree: null,
    };
  }

  if (checkedOutWorktree === resolvedRoot) {
    return {
      action: "fast-forward-checked-out",
      mainRef,
      previousSha: localMainSha,
      nextSha: upstreamSha,
      worktree: resolvedRoot,
    };
  }

  return {
    action: "skipped-other-worktree",
    mainRef,
    previousSha: localMainSha,
    nextSha: upstreamSha,
    worktree: checkedOutWorktree,
  };
}

function applyLocalMainPlan(root, plan) {
  if (plan.action === "fast-forward-ref") {
    runGitStrict(root, [
      "update-ref",
      plan.mainRef,
      plan.nextSha,
      plan.previousSha,
    ]);
    return {
      action: "fast-forwarded",
      previousSha: plan.previousSha,
      nextSha: plan.nextSha,
    };
  }
  if (plan.action === "fast-forward-checked-out") {
    const currentBranchRes = runGitCapture(root, [
      "symbolic-ref",
      "--quiet",
      "HEAD",
    ]);
    if (
      currentBranchRes.status === 0 &&
      currentBranchRes.stdout.trim() === plan.mainRef
    ) {
      runGitStrict(root, ["merge", "--ff-only", plan.nextSha]);
    } else {
      runGitStrict(root, [
        "update-ref",
        plan.mainRef,
        plan.nextSha,
        plan.previousSha,
      ]);
    }
    return {
      action: "fast-forwarded",
      previousSha: plan.previousSha,
      nextSha: plan.nextSha,
    };
  }
  return {
    action: plan.action,
    previousSha: plan.previousSha,
    nextSha: plan.nextSha,
    ...(plan.worktree === null ? {} : { worktree: plan.worktree }),
  };
}

function runVerificationGate(root, scriptRelPath, extraArgs) {
  const fullPath = path.join(root, scriptRelPath);
  if (!existsSync(fullPath)) {
    return {
      script: scriptRelPath,
      args: extraArgs,
      status: 1,
      stdout: "",
      stderr: `Required verification script not found: ${scriptRelPath}`,
    };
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
    stderr: result.stderr || (result.error ? String(result.error) : ""),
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
  const sha = resolveCommitOidStrict(root, "HEAD", "current HEAD");
  return { type: "detached", ref: sha };
}

export function rollbackSyncBranch(root, previousCheckout, syncBranch) {
  const rollbackErrors = [];

  try {
    if (existsSync(resolveGitPath(root, "MERGE_HEAD"))) {
      const abortRes = runGitCapture(root, ["merge", "--abort"]);
      if (abortRes.status !== 0) {
        rollbackErrors.push(
          `git merge --abort failed (exit ${abortRes.status}): ${(abortRes.stderr || abortRes.stdout).trim()}`,
        );
      }
    }
  } catch (error) {
    rollbackErrors.push(error instanceof Error ? error.message : String(error));
  }

  const checkoutArgs =
    previousCheckout.type === "branch"
      ? ["checkout", previousCheckout.ref]
      : ["checkout", "--detach", previousCheckout.ref];
  const checkoutRes = runGitCapture(root, checkoutArgs);
  if (checkoutRes.status !== 0) {
    rollbackErrors.push(
      `git ${checkoutArgs.join(" ")} failed (exit ${checkoutRes.status}): ${(checkoutRes.stderr || checkoutRes.stdout).trim()}`,
    );
  }

  if (tryResolveCommitOid(root, `refs/heads/${syncBranch}`) !== null) {
    const deleteRes = runGitCapture(root, ["branch", "-D", syncBranch]);
    if (deleteRes.status !== 0) {
      rollbackErrors.push(
        `git branch -D ${syncBranch} failed (exit ${deleteRes.status}): ${(deleteRes.stderr || deleteRes.stdout).trim()}`,
      );
    }
  }

  if (rollbackErrors.length > 0) {
    throw new Error(`Rollback failed: ${rollbackErrors.join("; ")}`);
  }
}

export function checkUpstreamSync(root, options = {}) {
  const resolvedOptions = {
    upstreamRemote: validateRemoteName(
      options.upstreamRemote ?? DEFAULT_UPSTREAM_REMOTE,
    ),
    upstreamBranch: validateBranchName(
      options.upstreamBranch ?? DEFAULT_UPSTREAM_BRANCH,
      "upstream branch",
    ),
    forkBranch: validateBranchName(
      options.forkBranch ?? DEFAULT_FORK_BRANCH,
      "fork branch",
    ),
    noFetch: options.noFetch ?? false,
    dryRunStrategy: options.dryRunStrategy ?? "auto",
  };
  return computeStatus(root, resolvedOptions, "check");
}

export function applyUpstreamSync(root, options = {}) {
  const resolvedOptions = {
    upstreamRemote: validateRemoteName(
      options.upstreamRemote ?? DEFAULT_UPSTREAM_REMOTE,
    ),
    upstreamBranch: validateBranchName(
      options.upstreamBranch ?? DEFAULT_UPSTREAM_BRANCH,
      "upstream branch",
    ),
    forkBranch: validateBranchName(
      options.forkBranch ?? DEFAULT_FORK_BRANCH,
      "fork branch",
    ),
    mainBranch: validateBranchName(
      options.mainBranch ?? DEFAULT_MAIN_BRANCH,
      "main branch",
    ),
    noFetch: options.noFetch ?? false,
    dryRunStrategy: options.dryRunStrategy ?? "auto",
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

  const status = computeStatus(root, resolvedOptions, "apply");
  const mainPlan =
    resolvedOptions.upstreamBranch === DEFAULT_UPSTREAM_BRANCH
      ? inspectLocalMainPlan(
          root,
          resolvedOptions.mainBranch,
          status.upstreamSha,
        )
      : {
          action: "skipped-non-main-upstream",
          mainRef: `refs/heads/${resolvedOptions.mainBranch}`,
          previousSha: tryResolveCommitOid(
            root,
            `refs/heads/${resolvedOptions.mainBranch}`,
          ),
          nextSha: null,
          worktree: null,
        };

  if (status.behind === 0) {
    const wouldAdvanceMain =
      mainPlan.action === "fast-forward-ref" ||
      mainPlan.action === "fast-forward-checked-out";
    if (!wouldAdvanceMain) {
      return {
        ...status,
        applied: false,
        rolledBack: false,
        syncBranch: null,
        mainFastForward: applyLocalMainPlan(root, mainPlan),
        gates: [],
        gatesPassed: true,
      };
    }

    const gates = [
      runVerificationGate(root, "scripts/check-decloud.mjs", [
        "--check-patch-surface",
        "--base",
        status.upstreamSha,
      ]),
      runVerificationGate(root, "scripts/check-repo-rules.mjs", []),
    ];
    if (gates.some((gate) => gate.status !== 0)) {
      return {
        ...status,
        applied: false,
        rolledBack: false,
        syncBranch: null,
        mainFastForward: {
          action: "skipped-gate-failed",
          previousSha: mainPlan.previousSha,
          nextSha: mainPlan.previousSha,
        },
        gates,
        gatesPassed: false,
      };
    }

    const mainResult = applyLocalMainPlan(root, mainPlan);
    return {
      ...status,
      applied: false,
      rolledBack: false,
      syncBranch: null,
      mainFastForward: mainResult,
      gates,
      gatesPassed: true,
    };
  }

  if (status.hasConflicts) {
    const conflictList = status.conflicts.join(", ");
    throw new Error(
      `Refusing --apply because merging ${status.upstreamRef} (${status.upstreamShortSha}) into ${status.forkRef} has ${status.conflicts.length} conflicting file(s): ${conflictList}. Resolve conflicts manually in a dedicated sync branch.`,
    );
  }

  const syncBranch = `sync/upstream-${status.upstreamShortSha}`;
  if (tryResolveCommitOid(root, `refs/heads/${syncBranch}`) !== null) {
    throw new Error(
      `Sync branch "${syncBranch}" already exists. Delete or inspect it before re-running --apply.`,
    );
  }

  const previousCheckout = getCurrentCheckoutTarget(root);
  let gates = [];
  let mergeCommitSha = null;
  let alreadyRolledBack = false;

  try {
    runGitStrict(root, ["checkout", "-b", syncBranch, status.forkSha]);

    const mergeResult = runGitCapture(root, [
      "merge",
      "--no-ff",
      "--no-edit",
      "-m",
      `chore(sync): merge ${status.upstreamRef} (${status.upstreamShortSha})`,
      status.upstreamSha,
    ]);
    if (mergeResult.error) {
      throw mergeResult.error;
    }
    const unmerged = runGitStrict(root, ["ls-files", "--unmerged"]).trim();
    if (mergeResult.status !== 0 || unmerged.length > 0) {
      const detail = (mergeResult.stderr || mergeResult.stdout).trim();
      throw new Error(
        `Merge failed with unresolved conflicts${detail ? `: ${detail}` : ""}`,
      );
    }

    gates = [
      runVerificationGate(root, "scripts/check-decloud.mjs", [
        "--check-patch-surface",
        "--base",
        status.upstreamSha,
      ]),
      runVerificationGate(root, "scripts/check-repo-rules.mjs", []),
    ];

    if (gates.some((gate) => gate.status !== 0)) {
      alreadyRolledBack = true;
      rollbackSyncBranch(root, previousCheckout, syncBranch);
      return {
        ...status,
        applied: false,
        rolledBack: true,
        syncBranch: null,
        attemptedSyncBranch: syncBranch,
        mainFastForward: {
          action: "skipped-rolled-back",
          previousSha: mainPlan.previousSha,
          nextSha: mainPlan.previousSha,
        },
        gates,
        gatesPassed: false,
      };
    }

    mergeCommitSha = resolveCommitOidStrict(root, "HEAD", "merge commit");
  } catch (mutationError) {
    if (alreadyRolledBack) {
      throw mutationError;
    }
    const baseMsg =
      mutationError instanceof Error
        ? mutationError.message
        : String(mutationError);
    try {
      rollbackSyncBranch(root, previousCheckout, syncBranch);
    } catch (rollbackError) {
      const rbMsg =
        rollbackError instanceof Error
          ? rollbackError.message
          : String(rollbackError);
      throw new Error(`${baseMsg}; ${rbMsg}`);
    }
    throw new Error(`${baseMsg} (rolled back cleanly)`);
  }

  const mainResult = applyLocalMainPlan(root, mainPlan);
  return {
    ...status,
    applied: true,
    rolledBack: false,
    syncBranch,
    mergeCommitSha,
    mainFastForward: mainResult,
    gates,
    gatesPassed: true,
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
  if (result.rolledBack) {
    lines.push(
      `  result: rolled back ${result.attemptedSyncBranch} cleanly after mandatory gate failure (local main left untouched).`,
    );
  } else if (!result.applied) {
    lines.push("  result: fork branch is already up to date with upstream.");
    return lines.join("\n");
  } else {
    lines.push(`  sync branch: ${result.syncBranch}`);
    lines.push(`  merge commit: ${result.mergeCommitSha.slice(0, 9)}`);
  }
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
  if (result.applied && result.gatesPassed) {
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
      "  --check                    Read-only sync status and non-destructive merge conflict dry-run",
      "  --apply                    Create sync/upstream-<sha> off fork, merge upstream, run mandatory gates, then fast-forward local main",
      "",
      "Options:",
      "  --upstream-remote <name>   Upstream remote name (default: upstream)",
      "  --upstream-branch <name>   Upstream branch name (default: main)",
      "  --fork-branch <ref>        Fork integration branch (default: feat/holepunch-p2p-decloud)",
      "  --main-branch <name>       Local upstream mirror branch (default: main)",
      "  --no-fetch                 Skip git fetch and use local remote-tracking refs",
      "  --fail-on-conflict         With --check, exit 2 when conflicts are detected",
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
    if (!result.gatesPassed) {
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

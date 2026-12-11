import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkUpstreamSync,
  parseWriteTreeConflicts,
  rollbackSyncBranch,
  validateBranchName,
  validateRemoteName,
} from "./sync-upstream.mjs";

const SYNC_SCRIPT_PATH = fileURLToPath(
  new URL("./sync-upstream.mjs", import.meta.url),
);

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Bot",
      GIT_AUTHOR_EMAIL: "test-bot@example.invalid",
      GIT_COMMITTER_NAME: "Test Bot",
      GIT_COMMITTER_EMAIL: "test-bot@example.invalid",
    },
  }).trim();
}

function runSyncCli(root, args) {
  return spawnSync(
    process.execPath,
    [SYNC_SCRIPT_PATH, "--root", root, ...args],
    {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test Bot",
        GIT_AUTHOR_EMAIL: "test-bot@example.invalid",
        GIT_COMMITTER_NAME: "Test Bot",
        GIT_COMMITTER_EMAIL: "test-bot@example.invalid",
      },
    },
  );
}

function writeGateStub(repoDir, scriptRelPath, exitCode, message) {
  const fullPath = path.join(repoDir, scriptRelPath);
  mkdirSync(path.dirname(fullPath), { recursive: true });
  writeFileSync(
    fullPath,
    `#!/usr/bin/env node\nconsole.log(${JSON.stringify(message)} + " " + process.argv.slice(2).join(" "));\nprocess.exit(${exitCode});\n`,
    "utf8",
  );
}

function createFixtureRepo(options = {}) {
  const baseDir = mkdtempSync(path.join(tmpdir(), "bb-sync-upstream-test-"));
  const upstreamBare = path.join(baseDir, "upstream.git");
  const upstreamWork = path.join(baseDir, "upstream-work");
  const forkWork = path.join(baseDir, "fork-work");

  mkdirSync(upstreamBare, { recursive: true });
  mkdirSync(upstreamWork, { recursive: true });
  git(upstreamBare, ["init", "--bare", "--initial-branch=main"]);

  git(upstreamWork, ["init", "--initial-branch=main"]);
  writeFileSync(path.join(upstreamWork, "shared.txt"), "base-line\n", "utf8");
  writeFileSync(path.join(upstreamWork, "upstream-only.txt"), "v1\n", "utf8");
  if (options.binaryAndRenameConflict) {
    writeFileSync(
      path.join(upstreamWork, "blob.bin"),
      Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff, 0x00, 0x10]),
    );
    writeFileSync(
      path.join(upstreamWork, "rename-base.txt"),
      "line-1\nline-2\nline-3\n",
      "utf8",
    );
    git(upstreamWork, ["add", "blob.bin", "rename-base.txt"]);
  }
  git(upstreamWork, ["add", "shared.txt", "upstream-only.txt"]);
  git(upstreamWork, ["commit", "-m", "initial upstream commit"]);
  git(upstreamWork, ["remote", "add", "origin", upstreamBare]);
  git(upstreamWork, ["push", "-u", "origin", "main"]);

  git(baseDir, ["clone", "--origin", "upstream", upstreamBare, forkWork]);
  git(forkWork, ["checkout", "-b", "feat/holepunch-p2p-decloud"]);
  writeFileSync(path.join(forkWork, "fork-only.txt"), "p2p-feature\n", "utf8");
  if (options.forkEditsShared) {
    writeFileSync(
      path.join(forkWork, "shared.txt"),
      "fork-conflicting-line\n",
      "utf8",
    );
  }
  if (options.binaryAndRenameConflict) {
    writeFileSync(
      path.join(forkWork, "blob.bin"),
      Buffer.from([0x00, 0xaa, 0xbb, 0xcc, 0x00, 0xdd]),
    );
    git(forkWork, ["mv", "rename-base.txt", "rename-fork.txt"]);
    git(forkWork, ["add", "blob.bin"]);
  }
  writeGateStub(
    forkWork,
    "scripts/check-decloud.mjs",
    options.decloudGateExitCode ?? 0,
    "DECLOUD_GATE",
  );
  writeGateStub(
    forkWork,
    "scripts/check-repo-rules.mjs",
    options.repoRulesGateExitCode ?? 0,
    "REPO_RULES_GATE",
  );
  git(forkWork, [
    "add",
    "fork-only.txt",
    "shared.txt",
    "scripts/check-decloud.mjs",
    "scripts/check-repo-rules.mjs",
  ]);
  git(forkWork, ["commit", "-m", "fork changes"]);

  if (options.upstreamAddsCleanCommit) {
    writeFileSync(path.join(upstreamWork, "upstream-only.txt"), "v2\n", "utf8");
    git(upstreamWork, ["add", "upstream-only.txt"]);
    git(upstreamWork, ["commit", "-m", "upstream clean update"]);
    git(upstreamWork, ["push", "origin", "main"]);
  }

  if (options.upstreamEditsShared) {
    writeFileSync(
      path.join(upstreamWork, "shared.txt"),
      "upstream-conflicting-line\n",
      "utf8",
    );
    git(upstreamWork, ["add", "shared.txt"]);
    git(upstreamWork, ["commit", "-m", "upstream conflicting update"]);
    git(upstreamWork, ["push", "origin", "main"]);
  }

  if (options.binaryAndRenameConflict) {
    writeFileSync(
      path.join(upstreamWork, "blob.bin"),
      Buffer.from([0x00, 0x11, 0x22, 0x33, 0x00, 0x44]),
    );
    git(upstreamWork, ["mv", "rename-base.txt", "rename-upstream.txt"]);
    git(upstreamWork, ["add", "blob.bin"]);
    git(upstreamWork, ["commit", "-m", "upstream binary and rename updates"]);
    git(upstreamWork, ["push", "origin", "main"]);
  }

  return {
    baseDir,
    forkWork,
    upstreamWork,
    cleanup: () => rmSync(baseDir, { recursive: true, force: true }),
  };
}

describe("sync-upstream.mjs", () => {
  it("validates remote and branch names strictly and rejects --skip-gates", () => {
    assert.throws(() => validateRemoteName("-upstream"), /Invalid git remote/u);
    assert.throws(() => validateRemoteName("up:stream"), /Invalid git remote/u);
    assert.throws(
      () => validateRemoteName("up..stream"),
      /Invalid git remote/u,
    );
    assert.throws(() => validateRemoteName("up stream"), /Invalid git remote/u);
    assert.throws(
      () => validateBranchName("main:refs/heads/main"),
      /Invalid branch/u,
    );
    assert.throws(() => validateBranchName("-main"), /Invalid branch/u);
    assert.throws(() => validateBranchName("a..b"), /Invalid branch/u);
    assert.throws(() => validateBranchName("bad branch"), /Invalid branch/u);
    assert.throws(
      () => validateBranchName("refs/heads/main"),
      /Invalid branch/u,
    );
    assert.equal(validateRemoteName("upstream"), "upstream");
    assert.equal(
      validateBranchName("feat/holepunch-p2p-decloud"),
      "feat/holepunch-p2p-decloud",
    );

    const fixture = createFixtureRepo({ upstreamAddsCleanCommit: true });
    try {
      const badRefspec = runSyncCli(fixture.forkWork, [
        "--check",
        "--upstream-branch",
        "main:refs/heads/pwned",
      ]);
      assert.equal(badRefspec.status, 1);
      assert.match(badRefspec.stderr, /Invalid upstream branch name/u);

      const skipFlag = runSyncCli(fixture.forkWork, [
        "--apply",
        "--skip-gates",
      ]);
      assert.equal(skipFlag.status, 1);
      assert.match(skipFlag.stderr, /Unknown option: --skip-gates/u);
    } finally {
      fixture.cleanup();
    }
  });

  it("fetches into FETCH_HEAD only during --check without mutating remote-tracking or local refs or dirty working tree", () => {
    const fixture = createFixtureRepo({ upstreamAddsCleanCommit: true });
    try {
      const headBefore = git(fixture.forkWork, ["rev-parse", "HEAD"]);
      const branchBefore = git(fixture.forkWork, ["branch", "--show-current"]);
      const mainBefore = git(fixture.forkWork, [
        "rev-parse",
        "refs/heads/main",
      ]);
      const remoteTrackingBefore = git(fixture.forkWork, [
        "rev-parse",
        "refs/remotes/upstream/main",
      ]);
      writeFileSync(
        path.join(fixture.forkWork, "untracked-note.txt"),
        "keep-me\n",
        "utf8",
      );
      writeFileSync(
        path.join(fixture.forkWork, "fork-only.txt"),
        "local-uncommitted-edit\n",
        "utf8",
      );
      const statusBefore = git(fixture.forkWork, ["status", "--porcelain=v1"]);

      const run = runSyncCli(fixture.forkWork, ["--check", "--json"]);
      assert.equal(run.status, 0, run.stderr);
      const report = JSON.parse(run.stdout);
      assert.equal(report.status, "clean");
      assert.equal(report.ahead, 1);
      assert.equal(report.behind, 1);
      assert.equal(report.hasConflicts, false);
      assert.deepEqual(report.conflicts, []);

      assert.equal(git(fixture.forkWork, ["rev-parse", "HEAD"]), headBefore);
      assert.equal(
        git(fixture.forkWork, ["branch", "--show-current"]),
        branchBefore,
      );
      assert.equal(
        git(fixture.forkWork, ["rev-parse", "refs/heads/main"]),
        mainBefore,
      );
      assert.equal(
        git(fixture.forkWork, ["rev-parse", "refs/remotes/upstream/main"]),
        remoteTrackingBefore,
      );
      assert.equal(
        git(fixture.forkWork, ["status", "--porcelain=v1"]),
        statusBefore,
      );
      assert.equal(
        readFileSync(path.join(fixture.forkWork, "fork-only.txt"), "utf8"),
        "local-uncommitted-edit\n",
      );
    } finally {
      fixture.cleanup();
    }
  });

  it("detects binary and rename conflicts in both default and isolated worktree fallback paths", () => {
    const fixture = createFixtureRepo({ binaryAndRenameConflict: true });
    try {
      const worktreesBefore = git(fixture.forkWork, [
        "worktree",
        "list",
        "--porcelain",
      ]);

      const defaultReport = checkUpstreamSync(fixture.forkWork, {
        dryRunStrategy: "auto",
      });
      assert.equal(defaultReport.status, "conflicts");
      assert.equal(defaultReport.hasConflicts, true);
      assert.ok(
        defaultReport.conflicts.includes("blob.bin"),
        `Expected blob.bin in ${JSON.stringify(defaultReport.conflicts)}`,
      );
      assert.ok(
        defaultReport.conflicts.some((entry) => entry.startsWith("rename-")),
        `Expected rename conflict in ${JSON.stringify(defaultReport.conflicts)}`,
      );

      const fallbackReport = checkUpstreamSync(fixture.forkWork, {
        dryRunStrategy: "worktree",
      });
      assert.equal(fallbackReport.dryRunMethod, "worktree-merge");
      assert.equal(fallbackReport.status, "conflicts");
      assert.equal(fallbackReport.hasConflicts, true);
      assert.ok(
        fallbackReport.conflicts.includes("blob.bin"),
        `Expected blob.bin in ${JSON.stringify(fallbackReport.conflicts)}`,
      );
      assert.ok(
        fallbackReport.conflicts.some((entry) => entry.startsWith("rename-")),
        `Expected rename conflict in ${JSON.stringify(fallbackReport.conflicts)}`,
      );

      assert.equal(
        git(fixture.forkWork, ["worktree", "list", "--porcelain"]),
        worktreesBefore,
      );
      assert.equal(git(fixture.forkWork, ["status", "--porcelain=v1"]), "");
    } finally {
      fixture.cleanup();
    }
  });

  it("reports conflicting files accurately in --check without mutating working tree", () => {
    const fixture = createFixtureRepo({
      forkEditsShared: true,
      upstreamEditsShared: true,
    });
    try {
      const headBefore = git(fixture.forkWork, ["rev-parse", "HEAD"]);
      const statusBefore = git(fixture.forkWork, ["status", "--porcelain=v1"]);

      const run = runSyncCli(fixture.forkWork, [
        "--check",
        "--fail-on-conflict",
        "--json",
      ]);
      assert.equal(run.status, 2, run.stderr);
      const report = JSON.parse(run.stdout);
      assert.equal(report.status, "conflicts");
      assert.equal(report.behind, 1);
      assert.equal(report.ahead, 1);
      assert.equal(report.hasConflicts, true);
      assert.deepEqual(report.conflicts, ["shared.txt"]);

      assert.equal(git(fixture.forkWork, ["rev-parse", "HEAD"]), headBefore);
      assert.equal(
        git(fixture.forkWork, ["status", "--porcelain=v1"]),
        statusBefore,
      );
    } finally {
      fixture.cleanup();
    }
  });

  it("refuses --apply when working tree has uncommitted or untracked changes", () => {
    const fixture = createFixtureRepo({ upstreamAddsCleanCommit: true });
    try {
      const mainBefore = git(fixture.forkWork, [
        "rev-parse",
        "refs/heads/main",
      ]);
      const branchBefore = git(fixture.forkWork, ["branch", "--show-current"]);

      writeFileSync(
        path.join(fixture.forkWork, "dirty-untracked.txt"),
        "untracked\n",
        "utf8",
      );

      const run = runSyncCli(fixture.forkWork, ["--apply"]);
      assert.equal(run.status, 1);
      assert.match(run.stderr, /dirty working tree/u);
      assert.equal(
        git(fixture.forkWork, ["rev-parse", "refs/heads/main"]),
        mainBefore,
      );
      assert.equal(
        git(fixture.forkWork, ["branch", "--show-current"]),
        branchBefore,
      );
      assert.equal(git(fixture.forkWork, ["branch", "--list", "sync/*"]), "");
    } finally {
      fixture.cleanup();
    }
  });

  it("refuses --apply when paused rebase-merge or rebase-apply (git am) state exists", () => {
    for (const sentinel of ["rebase-merge", "rebase-apply"]) {
      const fixture = createFixtureRepo({ upstreamAddsCleanCommit: true });
      try {
        const mainBefore = git(fixture.forkWork, [
          "rev-parse",
          "refs/heads/main",
        ]);
        const gitSentinelPath = git(fixture.forkWork, [
          "rev-parse",
          "--git-path",
          sentinel,
        ]);
        const resolvedSentinel = path.isAbsolute(gitSentinelPath)
          ? gitSentinelPath
          : path.join(fixture.forkWork, gitSentinelPath);
        mkdirSync(resolvedSentinel, { recursive: true });

        const run = runSyncCli(fixture.forkWork, ["--apply"]);
        assert.equal(run.status, 1);
        assert.match(run.stderr, new RegExp(sentinel, "u"));
        assert.equal(
          git(fixture.forkWork, ["rev-parse", "refs/heads/main"]),
          mainBefore,
        );
        assert.equal(git(fixture.forkWork, ["branch", "--list", "sync/*"]), "");
      } finally {
        fixture.cleanup();
      }
    }
  });

  it("refuses --apply cleanly on conflict without advancing local main", () => {
    const fixture = createFixtureRepo({
      forkEditsShared: true,
      upstreamEditsShared: true,
    });
    try {
      const branchBefore = git(fixture.forkWork, ["branch", "--show-current"]);
      const headBefore = git(fixture.forkWork, ["rev-parse", "HEAD"]);
      const mainBefore = git(fixture.forkWork, [
        "rev-parse",
        "refs/heads/main",
      ]);

      const run = runSyncCli(fixture.forkWork, ["--apply"]);
      assert.equal(run.status, 1);
      assert.match(run.stderr, /conflicting file\(s\): shared\.txt/u);
      assert.equal(
        git(fixture.forkWork, ["rev-parse", "refs/heads/main"]),
        mainBefore,
      );
      assert.equal(
        git(fixture.forkWork, ["branch", "--show-current"]),
        branchBefore,
      );
      assert.equal(git(fixture.forkWork, ["rev-parse", "HEAD"]), headBefore);
      assert.equal(git(fixture.forkWork, ["status", "--porcelain=v1"]), "");
      assert.equal(git(fixture.forkWork, ["branch", "--list", "sync/*"]), "");
    } finally {
      fixture.cleanup();
    }
  });

  it("creates sync/upstream-<shortsha>, merges, runs mandatory gates, and then fast-forwards local main on clean --apply", () => {
    const fixture = createFixtureRepo({ upstreamAddsCleanCommit: true });
    try {
      const expectedUpstreamSha = git(fixture.upstreamWork, [
        "rev-parse",
        "HEAD",
      ]);
      const expectedShortSha = git(fixture.upstreamWork, [
        "rev-parse",
        "--short=9",
        "HEAD",
      ]);

      const run = runSyncCli(fixture.forkWork, ["--apply", "--json"]);
      assert.equal(run.status, 0, run.stderr);
      const report = JSON.parse(run.stdout);

      assert.equal(report.applied, true);
      assert.equal(report.rolledBack, false);
      assert.equal(report.gatesPassed, true);
      assert.equal(report.syncBranch, `sync/upstream-${expectedShortSha}`);
      assert.equal(report.mainFastForward.action, "fast-forwarded");
      assert.equal(
        git(fixture.forkWork, ["rev-parse", "refs/heads/main"]),
        expectedUpstreamSha,
      );
      assert.equal(
        git(fixture.forkWork, ["branch", "--show-current"]),
        `sync/upstream-${expectedShortSha}`,
      );
      assert.equal(
        readFileSync(path.join(fixture.forkWork, "upstream-only.txt"), "utf8"),
        "v2\n",
      );
      assert.equal(report.gates.length, 2);
      assert.match(
        report.gates[0].stdout,
        /DECLOUD_GATE --check-patch-surface --base/u,
      );
      assert.match(report.gates[1].stdout, /REPO_RULES_GATE/u);
    } finally {
      fixture.cleanup();
    }
  });

  it("rolls back cleanly and keeps local main untouched when a mandatory post-merge gate fails", () => {
    const fixture = createFixtureRepo({
      upstreamAddsCleanCommit: true,
      decloudGateExitCode: 1,
    });
    try {
      const branchBefore = git(fixture.forkWork, ["branch", "--show-current"]);
      const headBefore = git(fixture.forkWork, ["rev-parse", "HEAD"]);
      const mainBefore = git(fixture.forkWork, [
        "rev-parse",
        "refs/heads/main",
      ]);

      const run = runSyncCli(fixture.forkWork, ["--apply", "--json"]);
      assert.equal(run.status, 1);
      const report = JSON.parse(run.stdout);
      assert.equal(report.applied, false);
      assert.equal(report.rolledBack, true);
      assert.equal(report.gatesPassed, false);
      assert.equal(report.gates[0].status, 1);

      assert.equal(
        git(fixture.forkWork, ["branch", "--show-current"]),
        branchBefore,
      );
      assert.equal(git(fixture.forkWork, ["rev-parse", "HEAD"]), headBefore);
      assert.equal(
        git(fixture.forkWork, ["rev-parse", "refs/heads/main"]),
        mainBefore,
      );
      assert.equal(git(fixture.forkWork, ["branch", "--list", "sync/*"]), "");
      assert.equal(git(fixture.forkWork, ["status", "--porcelain=v1"]), "");
    } finally {
      fixture.cleanup();
    }
  });

  it("propagates rollback errors instead of swallowing cleanup failures", () => {
    const fixture = createFixtureRepo({ upstreamAddsCleanCommit: false });
    try {
      assert.throws(
        () =>
          rollbackSyncBranch(
            fixture.forkWork,
            { type: "branch", ref: "nonexistent-branch-for-rollback-test" },
            "feat/holepunch-p2p-decloud",
          ),
        /Rollback failed:/u,
      );
    } finally {
      fixture.cleanup();
    }
  });

  it("fails closed on --no-fetch when the specified remote is missing even with a stale tracking ref", () => {
    const fixture = createFixtureRepo({ upstreamAddsCleanCommit: false });
    try {
      const headSha = git(fixture.forkWork, ["rev-parse", "refs/heads/main"]);
      git(fixture.forkWork, ["update-ref", "refs/remotes/ghost/main", headSha]);

      const checkRun = runSyncCli(fixture.forkWork, [
        "--check",
        "--no-fetch",
        "--upstream-remote",
        "ghost",
      ]);
      assert.equal(checkRun.status, 1);
      assert.match(checkRun.stderr, /Git remote "ghost" is not configured/u);

      const applyRun = runSyncCli(fixture.forkWork, [
        "--apply",
        "--no-fetch",
        "--upstream-remote",
        "ghost",
      ]);
      assert.equal(applyRun.status, 1);
      assert.match(applyRun.stderr, /Git remote "ghost" is not configured/u);
    } finally {
      fixture.cleanup();
    }
  });

  it("does not advance local main when syncing a non-main upstream branch", () => {
    const fixture = createFixtureRepo({ upstreamAddsCleanCommit: false });
    try {
      const mainBefore = git(fixture.forkWork, [
        "rev-parse",
        "refs/heads/main",
      ]);
      git(fixture.upstreamWork, ["checkout", "-b", "release/next"]);
      writeFileSync(
        path.join(fixture.upstreamWork, "release-only.txt"),
        "next\n",
        "utf8",
      );
      git(fixture.upstreamWork, ["add", "release-only.txt"]);
      git(fixture.upstreamWork, ["commit", "-m", "upstream release branch"]);
      git(fixture.upstreamWork, ["push", "-u", "origin", "release/next"]);

      const run = runSyncCli(fixture.forkWork, [
        "--apply",
        "--upstream-branch",
        "release/next",
        "--json",
      ]);
      assert.equal(run.status, 0, run.stderr);
      const report = JSON.parse(run.stdout);
      assert.equal(report.applied, true);
      assert.equal(report.gatesPassed, true);
      assert.equal(report.mainFastForward.action, "skipped-non-main-upstream");
      assert.equal(
        git(fixture.forkWork, ["rev-parse", "refs/heads/main"]),
        mainBefore,
      );
    } finally {
      fixture.cleanup();
    }
  });

  it("rolls back cleanly when a mid-mutation merge failure occurs after branch checkout", () => {
    const fixture = createFixtureRepo({ upstreamAddsCleanCommit: true });
    try {
      const branchBefore = git(fixture.forkWork, ["branch", "--show-current"]);
      const headBefore = git(fixture.forkWork, ["rev-parse", "HEAD"]);
      const mainBefore = git(fixture.forkWork, [
        "rev-parse",
        "refs/heads/main",
      ]);
      git(fixture.forkWork, ["config", "commit.gpgsign", "true"]);
      git(fixture.forkWork, [
        "config",
        "gpg.program",
        "/nonexistent-gpg-binary-for-rollback-test",
      ]);

      const run = runSyncCli(fixture.forkWork, ["--apply"]);
      assert.equal(run.status, 1);
      assert.match(run.stderr, /rolled back cleanly/u);
      assert.equal(
        git(fixture.forkWork, ["branch", "--show-current"]),
        branchBefore,
      );
      assert.equal(git(fixture.forkWork, ["rev-parse", "HEAD"]), headBefore);
      assert.equal(
        git(fixture.forkWork, ["rev-parse", "refs/heads/main"]),
        mainBefore,
      );
      assert.equal(git(fixture.forkWork, ["branch", "--list", "sync/*"]), "");
      assert.equal(git(fixture.forkWork, ["status", "--porcelain=v1"]), "");
    } finally {
      fixture.cleanup();
    }
  });

  it("does not advance local main when behind is 0 and a mandatory gate fails", () => {
    const fixture = createFixtureRepo({
      upstreamAddsCleanCommit: true,
      decloudGateExitCode: 1,
    });
    try {
      const mainBefore = git(fixture.forkWork, [
        "rev-parse",
        "refs/heads/main",
      ]);
      git(fixture.forkWork, ["fetch", "upstream", "main"]);
      git(fixture.forkWork, [
        "merge",
        "--no-ff",
        "-m",
        "already merged",
        "upstream/main",
      ]);

      const run = runSyncCli(fixture.forkWork, ["--apply", "--json"]);
      assert.equal(run.status, 1);
      const report = JSON.parse(run.stdout);
      assert.equal(report.behind, 0);
      assert.equal(report.gatesPassed, false);
      assert.equal(report.mainFastForward.action, "skipped-gate-failed");
      assert.equal(
        git(fixture.forkWork, ["rev-parse", "refs/heads/main"]),
        mainBefore,
      );
    } finally {
      fixture.cleanup();
    }
  });

  it("parses modern merge-tree --write-tree NUL-delimited conflict output", () => {
    const writeTreeRaw = "abc123\0apps/server/src/server.ts\0package.json\0\0";
    assert.deepEqual(parseWriteTreeConflicts(writeTreeRaw), [
      "apps/server/src/server.ts",
      "package.json",
    ]);
  });
});

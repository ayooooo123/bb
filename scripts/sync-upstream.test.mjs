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
  parseLegacyMergeTreeOutput,
  parseWriteTreeConflicts,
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

  return {
    baseDir,
    forkWork,
    upstreamWork,
    cleanup: () => rmSync(baseDir, { recursive: true, force: true }),
  };
}

describe("sync-upstream.mjs", () => {
  it("reports clean merge in --check without touching a dirty working tree or HEAD", () => {
    const fixture = createFixtureRepo({ upstreamAddsCleanCommit: true });
    try {
      const headBefore = git(fixture.forkWork, ["rev-parse", "HEAD"]);
      const branchBefore = git(fixture.forkWork, ["branch", "--show-current"]);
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
      const syncBranches = git(fixture.forkWork, [
        "branch",
        "--list",
        "sync/*",
      ]);
      assert.equal(syncBranches, "");
    } finally {
      fixture.cleanup();
    }
  });

  it("refuses --apply cleanly when upstream merge would conflict", () => {
    const fixture = createFixtureRepo({
      forkEditsShared: true,
      upstreamEditsShared: true,
    });
    try {
      const branchBefore = git(fixture.forkWork, ["branch", "--show-current"]);
      const headBefore = git(fixture.forkWork, ["rev-parse", "HEAD"]);

      const run = runSyncCli(fixture.forkWork, ["--apply"]);
      assert.equal(run.status, 1);
      assert.match(run.stderr, /conflicting file\(s\): shared\.txt/u);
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

  it("fast-forwards local main, creates sync/upstream-<shortsha>, merges, and runs gates on clean --apply", () => {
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

  it("fails --apply when a post-merge gate fails", () => {
    const fixture = createFixtureRepo({
      upstreamAddsCleanCommit: true,
      decloudGateExitCode: 1,
    });
    try {
      const run = runSyncCli(fixture.forkWork, ["--apply", "--json"]);
      assert.equal(run.status, 1);
      const report = JSON.parse(run.stdout);
      assert.equal(report.applied, true);
      assert.equal(report.gatesPassed, false);
      assert.equal(report.gates[0].status, 1);
    } finally {
      fixture.cleanup();
    }
  });

  it("parses both modern --write-tree and legacy merge-tree conflict outputs", () => {
    const writeTreeRaw = "abc123\0apps/server/src/server.ts\0package.json\0\0";
    assert.deepEqual(parseWriteTreeConflicts(writeTreeRaw), [
      "apps/server/src/server.ts",
      "package.json",
    ]);

    const legacyRaw = [
      "merged",
      "  result 100644 1111111111111111111111111111111111111111 clean.txt",
      "changed in both",
      "  base   100644 2222222222222222222222222222222222222222 shared.txt",
      "  our    100644 3333333333333333333333333333333333333333 shared.txt",
      "  their  100644 4444444444444444444444444444444444444444 shared.txt",
      "@@ -1 +1,5 @@",
      "+<<<<<<< .our",
      "+fork",
      "+=======",
      "+upstream",
      "+>>>>>>> .their",
      "added in both",
      "  our    100644 5555555555555555555555555555555555555555 both-added.txt",
      "  their  100644 6666666666666666666666666666666666666666 both-added.txt",
    ].join("\n");
    assert.deepEqual(parseLegacyMergeTreeOutput(legacyRaw), [
      "both-added.txt",
      "shared.txt",
    ]);
  });
});

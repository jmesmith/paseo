import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { DEFAULT_GIT_PROCESS_POLICY } from "../../utils/git-process-scheduler.js";
import {
  configureGitProcessPolicy,
  getGitCommandMetrics,
  runGitCommand,
  startGitCommandMetrics,
  stopGitCommandMetrics,
  waitForGitCommandMetricsIdle,
} from "../../utils/run-git-command.js";
import { captureWorktree, TURN_DIFF_CAPTURE_TIMEOUT_MS } from "./capture.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function initializeRepo(): { root: string; repo: string; paseoHome: string } {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "turn-diff-capture-")));
  const repo = join(root, "repo");
  const paseoHome = join(root, "paseo-home");
  mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "user.email", "test@getpaseo.com"]);
  git(repo, ["config", "user.name", "Paseo Test"]);
  writeFileSync(join(repo, "tracked.txt"), "committed\n");
  git(repo, ["add", "tracked.txt"]);
  git(repo, ["-c", "commit.gpgsign=false", "commit", "-m", "initial"]);
  return { root, repo, paseoHome };
}

describe("turn diff capture", () => {
  let root: string;
  let repo: string;
  let paseoHome: string;

  beforeEach(() => {
    ({ root, repo, paseoHome } = initializeRepo());
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("captures the worktree without changing HEAD, the real index, or the worktree", async () => {
    writeFileSync(join(repo, "tracked.txt"), "stashed\n");
    git(repo, ["stash", "push", "-m", "existing-stash"]);
    writeFileSync(join(repo, "tracked.txt"), "staged\n");
    git(repo, ["add", "tracked.txt"]);
    writeFileSync(join(repo, "tracked.txt"), "worktree\n");
    writeFileSync(join(repo, "untracked.txt"), "untracked\n");

    const before = {
      head: git(repo, ["rev-parse", "HEAD"]),
      indexTree: git(repo, ["write-tree"]),
      status: git(repo, ["status", "--porcelain=v1"]),
      stash: git(repo, ["stash", "list"]),
      tracked: readFileSync(join(repo, "tracked.txt"), "utf8"),
      untracked: readFileSync(join(repo, "untracked.txt"), "utf8"),
    };

    const result = await captureWorktree({
      cwd: repo,
      paseoHome,
      serverId: "srv_test",
      captureId: "capture-1",
    });

    expect(result.status).toBe("captured");
    if (result.status !== "captured") {
      throw new Error(result.error);
    }
    expect(git(repo, ["show", `${result.treeOid}:tracked.txt`])).toBe("worktree");
    expect(git(repo, ["show", `${result.treeOid}:untracked.txt`])).toBe("untracked");
    expect(git(repo, ["rev-parse", result.refName])).toBe(result.treeOid);
    expect(result.indexPath.startsWith(join(paseoHome, "turn-diffs", "indexes"))).toBe(true);
    expect(existsSync(result.indexPath)).toBe(true);
    expect({
      head: git(repo, ["rev-parse", "HEAD"]),
      indexTree: git(repo, ["write-tree"]),
      status: git(repo, ["status", "--porcelain=v1"]),
      stash: git(repo, ["stash", "list"]),
      tracked: readFileSync(join(repo, "tracked.txt"), "utf8"),
      untracked: readFileSync(join(repo, "untracked.txt"), "utf8"),
    }).toEqual(before);
  });

  test("captures an unborn repository from an empty tree", async () => {
    const unbornRepo = join(root, "unborn");
    mkdirSync(unbornRepo);
    git(unbornRepo, ["init", "-b", "main"]);
    writeFileSync(join(unbornRepo, "first.txt"), "first\n");

    const result = await captureWorktree({
      cwd: unbornRepo,
      paseoHome,
      serverId: "srv_test",
      captureId: "unborn",
    });

    expect(result.status).toBe("captured");
    if (result.status !== "captured") {
      throw new Error(result.error);
    }
    expect(git(unbornRepo, ["show", `${result.treeOid}:first.txt`])).toBe("first");
    expect(git(unbornRepo, ["status", "--porcelain=v1"])).toBe("?? first.txt");
  });

  test("excludes ignored files", async () => {
    writeFileSync(join(repo, ".gitignore"), "private.txt\n");
    writeFileSync(join(repo, "private.txt"), "secret\n");

    const result = await captureWorktree({
      cwd: repo,
      paseoHome,
      serverId: "srv_test",
      captureId: "ignored",
    });

    expect(result.status).toBe("captured");
    if (result.status !== "captured") {
      throw new Error(result.error);
    }
    expect(git(repo, ["ls-tree", "-r", "--name-only", result.treeOid]).split("\n")).toEqual([
      ".gitignore",
      "tracked.txt",
    ]);
  });

  test("pins the captured tree across git garbage collection", async () => {
    writeFileSync(join(repo, "only-in-capture.txt"), "kept\n");
    const result = await captureWorktree({
      cwd: repo,
      paseoHome,
      serverId: "srv_test",
      captureId: "gc",
    });
    expect(result.status).toBe("captured");
    if (result.status !== "captured") {
      throw new Error(result.error);
    }

    rmSync(join(repo, "only-in-capture.txt"));
    git(repo, ["gc", "--prune=now"]);

    expect(git(repo, ["show", `${result.treeOid}:only-in-capture.txt`])).toBe("kept");
  });

  test("reports capture phases before pinning the ref", async () => {
    const phases: Array<{
      phase: string;
      treeOid: string | null;
      refExists: boolean;
    }> = [];

    const result = await captureWorktree({
      cwd: repo,
      paseoHome,
      serverId: "srv_test",
      captureId: "journaled",
      onPhase: async (phase) => {
        phases.push({
          phase: phase.phase,
          treeOid: phase.treeOid,
          refExists:
            git(repo, ["for-each-ref", "--format=%(refname)", phase.refName]) === phase.refName,
        });
      },
    });

    expect(result.status).toBe("captured");
    expect(phases).toEqual([
      { phase: "identity_resolved", treeOid: null, refExists: false },
      {
        phase: "tree_written",
        treeOid: result.status === "captured" ? result.treeOid : null,
        refExists: false,
      },
    ]);
  });

  test("fails open when the capture deadline expires", async () => {
    expect(TURN_DIFF_CAPTURE_TIMEOUT_MS).toBe(5_000);

    const result = await captureWorktree({
      cwd: repo,
      paseoHome,
      serverId: "srv_test",
      captureId: "timeout",
      timeoutMs: 0,
    });

    expect(result).toMatchObject({
      status: "failed",
      error: "Turn diff capture timed out after 0ms",
    });
    expect(git(repo, ["for-each-ref", "--format=%(refname)", "refs/paseo/srv_test"])).toBe("");
  });

  test("fails open on schedule while Git execution is saturated", async () => {
    const blockerScript = join(root, "block-git.cjs");
    writeFileSync(blockerScript, "setTimeout(() => {}, 1000);\n");
    configureGitProcessPolicy({ maxProcessConcurrency: 1, maxProcessesPerSecond: 64 });
    startGitCommandMetrics();
    let blockerCompleted = false;
    const blocker = runGitCommand(
      ["-c", `alias.block=!"${process.execPath}" "${blockerScript}"`, "block"],
      { cwd: repo },
    ).then(() => {
      blockerCompleted = true;
      return undefined;
    });

    try {
      await expect.poll(() => getGitCommandMetrics().active).toBe(1);

      const result = await captureWorktree({
        cwd: repo,
        paseoHome,
        serverId: "srv_test",
        captureId: "saturated",
        timeoutMs: 50,
      });

      expect(result).toMatchObject({
        status: "failed",
        error: "Turn diff capture timed out after 50ms",
      });
      expect(blockerCompleted).toBe(false);
    } finally {
      await blocker;
      await waitForGitCommandMetricsIdle({ quietMs: 20, timeoutMs: 2_000 });
      stopGitCommandMetrics();
      configureGitProcessPolicy(DEFAULT_GIT_PROCESS_POLICY);
    }
  });

  test("serializes concurrent captures for one worktree", async () => {
    startGitCommandMetrics();
    const captures = await Promise.all([
      captureWorktree({
        cwd: repo,
        paseoHome,
        serverId: "srv_test",
        captureId: "concurrent-1",
      }),
      captureWorktree({
        cwd: repo,
        paseoHome,
        serverId: "srv_test",
        captureId: "concurrent-2",
      }),
    ]);
    const metrics = stopGitCommandMetrics();

    expect(captures.map((capture) => capture.status)).toEqual(["captured", "captured"]);
    const indexCommands = metrics.commands.filter((command) =>
      ["read-tree", "add", "write-tree"].includes(command.args[0] ?? ""),
    );
    expect(indexCommands).toHaveLength(8);
    for (let index = 1; index < indexCommands.length; index += 1) {
      const previous = indexCommands[index - 1];
      const current = indexCommands[index];
      if (!previous || !current) {
        throw new Error("Expected adjacent capture commands");
      }
      expect(current.startedAtMs).toBeGreaterThanOrEqual(
        previous.startedAtMs + previous.durationMs,
      );
    }
  });
});

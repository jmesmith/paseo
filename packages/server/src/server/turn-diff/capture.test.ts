import { execFileSync, spawnSync } from "node:child_process";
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
import {
  runGitCommand,
  startGitCommandMetrics,
  stopGitCommandMetrics,
  type GitCommandOptions,
  type GitCommandResult,
} from "../../utils/run-git-command.js";
import {
  buildPaseoCaptureRefName,
  captureWorktree,
  captureWorktreeNow,
  getCaptureIndexPath,
  listCaptureIndexIdentities,
  type CaptureRuntime,
  TURN_DIFF_CAPTURE_TIMEOUT_MS,
  type WorktreeCapture,
} from "./capture.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function gitFails(cwd: string, args: string[]): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  expect(result.status).not.toBe(0);
}

const TEST_RUNTIME: CaptureRuntime = {
  runGit: runGitCommand,
  now: Date.now,
  deadlines: { schedule: () => () => undefined },
};

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolvePromise!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  return { promise, resolve: resolvePromise };
}

class ManualDeadlines {
  private callbacks = new Set<() => void>();

  readonly scheduler = {
    schedule: (callback: () => void) => {
      this.callbacks.add(callback);
      return () => this.callbacks.delete(callback);
    },
  };

  expire(): void {
    const callbacks = [...this.callbacks];
    this.callbacks.clear();
    for (const callback of callbacks) callback();
  }
}

function neverStartingGit(options: GitCommandOptions): Promise<GitCommandResult> {
  return new Promise((_resolve, reject) => {
    const abort = () => reject(options.signal?.reason);
    if (options.signal?.aborted) {
      abort();
      return;
    }
    options.signal?.addEventListener("abort", abort, { once: true });
  });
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

function requireCapture(capture: Awaited<ReturnType<typeof captureWorktree>>): WorktreeCapture {
  expect(capture.status).toBe("captured");
  if (capture.status !== "captured") throw new Error(capture.error);
  return capture;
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

    const result = requireCapture(
      await captureWorktree({
        cwd: repo,
        paseoHome,
        serverId: "srv_test",
        captureId: "capture-1",
        runtime: TEST_RUNTIME,
      }),
    );

    expect(git(repo, ["show", `${result.treeOid}:tracked.txt`])).toBe("worktree");
    expect(git(repo, ["show", `${result.treeOid}:untracked.txt`])).toBe("untracked");
    expect(git(repo, ["rev-parse", result.refName])).toBe(result.treeOid);
    const indexPath = getCaptureIndexPath({ paseoHome, ...result });
    expect(indexPath.startsWith(join(paseoHome, "turn-diffs", "indexes"))).toBe(true);
    expect(indexPath.startsWith(repo)).toBe(false);
    expect(existsSync(indexPath)).toBe(true);
    await expect(listCaptureIndexIdentities(paseoHome)).resolves.toEqual([
      { gitCommonDir: realpathSync.native(join(repo, ".git")), worktreeRoot: repo },
    ]);
    expect(git(repo, ["ls-tree", "-r", "--name-only", result.treeOid])).not.toContain(".index");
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

    const result = requireCapture(
      await captureWorktree({
        cwd: unbornRepo,
        paseoHome,
        serverId: "srv_test",
        captureId: "unborn",
        runtime: TEST_RUNTIME,
      }),
    );

    expect(git(unbornRepo, ["show", `${result.treeOid}:first.txt`])).toBe("first");
    expect(git(unbornRepo, ["status", "--porcelain=v1"])).toBe("?? first.txt");
  });

  test("reseeds when ignore content changes", async () => {
    writeFileSync(join(repo, "temporary.secret"), "secret\n");
    const beforeIgnore = requireCapture(
      await captureWorktree({
        cwd: repo,
        paseoHome,
        serverId: "srv_test",
        captureId: "before-ignore",
        runtime: TEST_RUNTIME,
      }),
    );
    expect(git(repo, ["show", `${beforeIgnore.treeOid}:temporary.secret`])).toBe("secret");

    writeFileSync(join(repo, ".gitignore"), "*.secret\n");
    const afterIgnore = requireCapture(
      await captureWorktree({
        cwd: repo,
        paseoHome,
        serverId: "srv_test",
        captureId: "after-ignore",
        runtime: TEST_RUNTIME,
      }),
    );

    expect(git(repo, ["ls-tree", "-r", "--name-only", afterIgnore.treeOid]).split("\n")).toEqual([
      ".gitignore",
      "tracked.txt",
    ]);

    rmSync(join(repo, ".gitignore"));
    const afterRemoval = requireCapture(
      await captureWorktree({
        cwd: repo,
        paseoHome,
        serverId: "srv_test",
        captureId: "after-ignore-removal",
        runtime: TEST_RUNTIME,
      }),
    );
    expect(git(repo, ["show", `${afterRemoval.treeOid}:temporary.secret`])).toBe("secret");
  });

  test("reseeds when core.excludesFile changes", async () => {
    const firstExcludesFile = join(root, "first-excludes");
    const secondExcludesFile = join(root, "second-excludes");
    writeFileSync(firstExcludesFile, "*.first\n");
    writeFileSync(secondExcludesFile, "*.second\n");
    writeFileSync(join(repo, "ignored.first"), "first\n");
    writeFileSync(join(repo, "ignored.second"), "second\n");
    git(repo, ["config", "core.excludesFile", firstExcludesFile]);

    const first = requireCapture(
      await captureWorktree({
        cwd: repo,
        paseoHome,
        serverId: "srv_test",
        captureId: "first-excludes-file",
        runtime: TEST_RUNTIME,
      }),
    );
    expect(git(repo, ["ls-tree", "-r", "--name-only", first.treeOid]).split("\n")).toEqual([
      "ignored.second",
      "tracked.txt",
    ]);

    git(repo, ["config", "core.excludesFile", secondExcludesFile]);
    const second = requireCapture(
      await captureWorktree({
        cwd: repo,
        paseoHome,
        serverId: "srv_test",
        captureId: "second-excludes-file",
        runtime: TEST_RUNTIME,
      }),
    );
    expect(git(repo, ["ls-tree", "-r", "--name-only", second.treeOid]).split("\n")).toEqual([
      "ignored.first",
      "tracked.txt",
    ]);
  });

  test("reseeds when a nested gitignore is added after the path list is cached", async () => {
    const nestedDirectory = join(repo, "nested");
    mkdirSync(nestedDirectory);
    writeFileSync(join(nestedDirectory, "generated.txt"), "generated\n");
    const beforeIgnore = requireCapture(
      await captureWorktree({
        cwd: repo,
        paseoHome,
        serverId: "srv_test",
        captureId: "before-nested-ignore",
        runtime: TEST_RUNTIME,
      }),
    );
    expect(git(repo, ["show", `${beforeIgnore.treeOid}:nested/generated.txt`])).toBe("generated");

    writeFileSync(join(nestedDirectory, ".gitignore"), "generated.txt\n");
    const afterIgnore = requireCapture(
      await captureWorktree({
        cwd: repo,
        paseoHome,
        serverId: "srv_test",
        captureId: "after-nested-ignore",
        runtime: TEST_RUNTIME,
      }),
    );

    expect(git(repo, ["ls-tree", "-r", "--name-only", afterIgnore.treeOid]).split("\n")).toEqual([
      "nested/.gitignore",
      "tracked.txt",
    ]);
  });

  test("reuses the capture index after HEAD changes", async () => {
    requireCapture(
      await captureWorktree({
        cwd: repo,
        paseoHome,
        serverId: "srv_test",
        captureId: "first-head",
        runtime: TEST_RUNTIME,
      }),
    );
    writeFileSync(join(repo, "tracked.txt"), "next commit\n");
    git(repo, ["add", "tracked.txt"]);
    git(repo, ["-c", "commit.gpgsign=false", "commit", "-m", "next"]);

    startGitCommandMetrics();
    const afterCommit = requireCapture(
      await captureWorktree({
        cwd: repo,
        paseoHome,
        serverId: "srv_test",
        captureId: "second-head",
        runtime: TEST_RUNTIME,
      }),
    );
    const metrics = stopGitCommandMetrics();

    expect(git(repo, ["show", `${afterCommit.treeOid}:tracked.txt`])).toBe("next commit");
    expect(metrics.commands.filter((command) => command.args[0] === "read-tree")).toEqual([]);
    expect(
      metrics.commands.filter(
        (command) => command.args[0] === "rev-parse" && command.args.includes("--git-common-dir"),
      ),
    ).toEqual([]);
    expect(metrics.commands.filter((command) => command.args[0] === "ls-files")).toEqual([]);
    expect(
      metrics.commands.filter(
        (command) => command.args[0] === "config" && command.args.includes("core.excludesFile"),
      ),
    ).toHaveLength(1);
  });

  test("uses a read-tree seed for a split real index", async () => {
    git(repo, ["config", "core.splitIndex", "true"]);
    git(repo, ["update-index", "--split-index"]);

    startGitCommandMetrics();
    requireCapture(
      await captureWorktree({
        cwd: repo,
        paseoHome,
        serverId: "srv_test",
        captureId: "split-index",
        runtime: TEST_RUNTIME,
      }),
    );
    const metrics = stopGitCommandMetrics();

    expect(metrics.commands.filter((command) => command.args[0] === "read-tree")).toHaveLength(2);
  });

  test("restages a copied unmerged index before write-tree", async () => {
    git(repo, ["switch", "-c", "other"]);
    writeFileSync(join(repo, "tracked.txt"), "other\n");
    git(repo, ["add", "tracked.txt"]);
    git(repo, ["-c", "commit.gpgsign=false", "commit", "-m", "other"]);
    git(repo, ["switch", "main"]);
    writeFileSync(join(repo, "tracked.txt"), "main\n");
    git(repo, ["add", "tracked.txt"]);
    git(repo, ["-c", "commit.gpgsign=false", "commit", "-m", "main"]);
    gitFails(repo, ["merge", "other"]);
    expect(git(repo, ["ls-files", "-u", "--", "tracked.txt"])).not.toBe("");

    const result = requireCapture(
      await captureWorktree({
        cwd: repo,
        paseoHome,
        serverId: "srv_test",
        captureId: "unmerged",
        runtime: TEST_RUNTIME,
      }),
    );

    expect(git(repo, ["show", `${result.treeOid}:tracked.txt`])).toContain("<<<<<<< HEAD");
    expect(git(repo, ["ls-files", "-u", "--", "tracked.txt"])).not.toBe("");
  });

  test("pins the captured tree across git garbage collection", async () => {
    writeFileSync(join(repo, "only-in-capture.txt"), "kept\n");
    const result = requireCapture(
      await captureWorktree({
        cwd: repo,
        paseoHome,
        serverId: "srv_test",
        captureId: "gc",
        runtime: TEST_RUNTIME,
      }),
    );

    rmSync(join(repo, "only-in-capture.txt"));
    git(repo, ["gc", "--prune=now"]);

    expect(git(repo, ["show", `${result.treeOid}:only-in-capture.txt`])).toBe("kept");
  });

  test("invalidates the capture index after a failed capture", async () => {
    const first = requireCapture(
      await captureWorktree({
        cwd: repo,
        paseoHome,
        serverId: "srv_test",
        captureId: "before-failure",
        runtime: TEST_RUNTIME,
      }),
    );
    const failingRuntime: CaptureRuntime = {
      ...TEST_RUNTIME,
      runGit: (args, options) =>
        args[0] === "add"
          ? Promise.reject(new Error("injected add failure"))
          : runGitCommand(args, options),
    };

    const failed = await captureWorktree({
      cwd: repo,
      paseoHome,
      serverId: "srv_test",
      captureId: "failed",
      runtime: failingRuntime,
    });

    expect(failed).toMatchObject({
      status: "failed",
      reason: "git_error",
      error: "injected add failure",
    });
    expect(existsSync(getCaptureIndexPath({ paseoHome, ...first }))).toBe(false);
  });

  test("reports queued and running deadline failures without real timers", async () => {
    expect(TURN_DIFF_CAPTURE_TIMEOUT_MS).toBe(5_000);
    const queuedDeadlines = new ManualDeadlines();
    const queued = captureWorktree({
      cwd: repo,
      paseoHome,
      serverId: "srv_test",
      captureId: "queued-timeout",
      timeoutMs: 50,
      runtime: {
        runGit: (_args, options) => neverStartingGit(options),
        now: () => 0,
        deadlines: queuedDeadlines.scheduler,
      },
    });
    queuedDeadlines.expire();
    await expect(queued).resolves.toMatchObject({
      status: "failed",
      reason: "timeout_queued",
    });

    const runningDeadlines = new ManualDeadlines();
    const running = captureWorktree({
      cwd: repo,
      paseoHome,
      serverId: "srv_test",
      captureId: "running-timeout",
      timeoutMs: 50,
      runtime: {
        runGit: (_args, options) => {
          options.onStart?.();
          return neverStartingGit(options);
        },
        now: () => 0,
        deadlines: runningDeadlines.scheduler,
      },
    });
    runningDeadlines.expire();
    await expect(running).resolves.toMatchObject({
      status: "failed",
      reason: "timeout_running",
    });
  });

  test("shares concurrent now captures for one worktree", async () => {
    const releaseAdd = deferred<void>();
    const addStarted = deferred<void>();
    let addCount = 0;
    let commonDirCount = 0;
    const runtime: CaptureRuntime = {
      ...TEST_RUNTIME,
      runGit: async (args, options) => {
        if (args[0] === "rev-parse" && args.includes("--git-common-dir")) {
          commonDirCount += 1;
        }
        if (args[0] === "add") {
          addCount += 1;
          addStarted.resolve();
          await releaseAdd.promise;
        }
        return runGitCommand(args, options);
      },
    };

    const first = captureWorktreeNow({ cwd: repo, paseoHome, runtime });
    await addStarted.promise;
    const second = captureWorktreeNow({ cwd: repo, paseoHome, runtime });
    await Promise.resolve();
    releaseAdd.resolve();
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(firstResult.status).toBe("captured");
    expect(secondResult).toEqual(firstResult);
    expect(addCount).toBe(1);
    expect(commonDirCount).toBe(1);
  });

  test("runs a queued start capture before a pending now capture", async () => {
    const releaseBlocker = deferred<void>();
    const blockerStarted = deferred<void>();
    const startIdentityResolved = deferred<void>();
    const events: string[] = [];
    let shouldBlockFirstAdd = true;
    const runtime: CaptureRuntime = {
      ...TEST_RUNTIME,
      runGit: async (args, options) => {
        if (args[0] === "add" && shouldBlockFirstAdd) {
          shouldBlockFirstAdd = false;
          blockerStarted.resolve();
          await releaseBlocker.promise;
        }
        if (args[0] === "write-tree") events.push("write-tree");
        if (args[0] === "update-ref") events.push(args[1] ?? "update-ref");
        return runGitCommand(args, options);
      },
    };
    const blocker = captureWorktree({
      cwd: repo,
      paseoHome,
      serverId: "srv_test",
      captureId: "blocker",
      purpose: "baseline",
      runtime,
    });
    await blockerStarted.promise;
    const now = captureWorktreeNow({ cwd: repo, paseoHome, runtime });
    await Promise.resolve();
    const start = captureWorktree({
      cwd: repo,
      paseoHome,
      serverId: "srv_test",
      captureId: "start",
      purpose: "start",
      runtime,
      onPhase: async (phase) => {
        if (phase.phase === "identity_resolved") startIdentityResolved.resolve();
      },
    });
    await startIdentityResolved.promise;
    await Promise.resolve();
    releaseBlocker.resolve();
    await Promise.all([blocker, now, start]);

    expect(events).toEqual([
      "write-tree",
      "refs/paseo/srv_test/blocker",
      "write-tree",
      "refs/paseo/srv_test/start",
      "write-tree",
    ]);
  });

  test("rejects invalid server ids where capture refs are constructed", async () => {
    for (const serverId of [
      "bad.lock",
      "bad..id",
      "bad id",
      "bad/control",
      "bad\u0001control",
      ".hidden",
      "trailing.",
      "@",
    ]) {
      expect(() => buildPaseoCaptureRefName(serverId, "turns/agent/turn/start")).toThrow(
        "Invalid Git ref component",
      );
      await expect(
        captureWorktree({
          cwd: repo,
          paseoHome,
          serverId,
          captureId: "capture",
          runtime: TEST_RUNTIME,
        }),
      ).resolves.toMatchObject({ status: "failed", reason: "git_error" });
    }
    expect(buildPaseoCaptureRefName("srv_valid-1", "turns/agent/turn/start")).toBe(
      "refs/paseo/srv_valid-1/turns/agent/turn/start",
    );
  });
});

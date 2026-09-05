import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { captureWorktree, pruneOrphanedPaseoCaptureRefs, type WorktreeCapture } from "./capture.js";
import { baselineCaptureId, ManualBaselineStore, type ManualBaseline } from "./baseline.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("ManualBaselineStore", () => {
  let root: string;
  let repo: string;
  let paseoHome: string;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "turn-diff-baselines-")));
    repo = join(root, "repo");
    paseoHome = join(root, "paseo-home");
    mkdirSync(repo);
    git(repo, ["init", "-b", "main"]);
    writeFileSync(join(repo, "tracked.txt"), "initial\n");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  async function captureBaseline(id: string, content: string): Promise<WorktreeCapture> {
    writeFileSync(join(repo, "tracked.txt"), content);
    const capture = await captureWorktree({
      cwd: repo,
      paseoHome,
      serverId: "srv_test",
      captureId: baselineCaptureId(id),
      purpose: "baseline",
    });
    expect(capture.status).toBe("captured");
    if (capture.status !== "captured") throw new Error(capture.error);
    return capture;
  }

  function baseline(capture: WorktreeCapture, capturedAt: string): ManualBaseline {
    return {
      gitCommonDir: capture.gitCommonDir,
      worktreeRoot: capture.worktreeRoot,
      treeOid: capture.treeOid,
      refName: capture.refName,
      capturedAt,
    };
  }

  async function sweep(store: ManualBaselineStore): Promise<void> {
    await pruneOrphanedPaseoCaptureRefs({
      paseoHome,
      serverId: "srv_test",
      referencedRefs: await store.listCaptureRefs(),
    });
  }

  test("loads a pinned baseline after restart", async () => {
    const store = new ManualBaselineStore(paseoHome, "srv_test");
    await store.initialize();
    const capture = await captureBaseline("first", "first\n");
    const record = baseline(capture, "2026-08-23T01:00:00.000Z");
    expect(await store.replace(record)).toBeNull();

    const restarted = new ManualBaselineStore(paseoHome, "srv_test");
    await restarted.initialize();
    await sweep(restarted);

    await expect(
      restarted.get({ gitCommonDir: capture.gitCommonDir, worktreeRoot: capture.worktreeRoot }),
    ).resolves.toEqual(record);
    expect(restarted.peek(capture.worktreeRoot)).toEqual(record);
    expect(git(repo, ["rev-parse", capture.refName])).toBe(capture.treeOid);
  });

  test("prunes a newly pinned ref when replacement did not commit", async () => {
    const store = new ManualBaselineStore(paseoHome, "srv_test");
    await store.initialize();
    const oldCapture = await captureBaseline("old", "old\n");
    const oldBaseline = baseline(oldCapture, "2026-08-23T01:00:00.000Z");
    await store.replace(oldBaseline);
    const uncommittedCapture = await captureBaseline("new", "new\n");

    const restarted = new ManualBaselineStore(paseoHome, "srv_test");
    await restarted.initialize();
    await sweep(restarted);

    await expect(
      restarted.get({
        gitCommonDir: oldCapture.gitCommonDir,
        worktreeRoot: oldCapture.worktreeRoot,
      }),
    ).resolves.toEqual(oldBaseline);
    expect(git(repo, ["rev-parse", oldCapture.refName])).toBe(oldCapture.treeOid);
    expect(git(repo, ["for-each-ref", "--format=%(refname)", uncommittedCapture.refName])).toBe("");
  });

  test("prunes the old ref when replacement committed before release", async () => {
    const store = new ManualBaselineStore(paseoHome, "srv_test");
    await store.initialize();
    const oldCapture = await captureBaseline("old", "old\n");
    await store.replace(baseline(oldCapture, "2026-08-23T01:00:00.000Z"));
    const newCapture = await captureBaseline("new", "new\n");
    const newBaseline = baseline(newCapture, "2026-08-23T02:00:00.000Z");
    await store.replace(newBaseline);

    const restarted = new ManualBaselineStore(paseoHome, "srv_test");
    await restarted.initialize();
    await sweep(restarted);

    await expect(
      restarted.get({
        gitCommonDir: newCapture.gitCommonDir,
        worktreeRoot: newCapture.worktreeRoot,
      }),
    ).resolves.toEqual(newBaseline);
    expect(git(repo, ["rev-parse", newCapture.refName])).toBe(newCapture.treeOid);
    expect(git(repo, ["for-each-ref", "--format=%(refname)", oldCapture.refName])).toBe("");
  });

  test("removes a baseline record whose pinned ref is missing", async () => {
    const store = new ManualBaselineStore(paseoHome, "srv_test");
    await store.initialize();
    const capture = await captureBaseline("missing", "missing\n");
    await store.replace(baseline(capture, "2026-08-23T01:00:00.000Z"));
    git(repo, ["update-ref", "-d", capture.refName]);

    const restarted = new ManualBaselineStore(paseoHome, "srv_test");
    await restarted.initialize();
    await sweep(restarted);

    await expect(
      restarted.get({ gitCommonDir: capture.gitCommonDir, worktreeRoot: capture.worktreeRoot }),
    ).resolves.toBeNull();
  });

  test("clears the record before its ref is released", async () => {
    const store = new ManualBaselineStore(paseoHome, "srv_test");
    await store.initialize();
    const capture = await captureBaseline("clear", "clear\n");
    const record = baseline(capture, "2026-08-23T01:00:00.000Z");
    await store.replace(record);

    await expect(store.clear(capture)).resolves.toEqual(record);
    await expect(store.get(capture)).resolves.toBeNull();
    expect(store.peek(capture.worktreeRoot)).toBeNull();
    expect(git(repo, ["rev-parse", capture.refName])).toBe(capture.treeOid);

    await sweep(store);
    expect(git(repo, ["for-each-ref", "--format=%(refname)", capture.refName])).toBe("");
  });
});

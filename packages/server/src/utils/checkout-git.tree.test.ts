import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { captureWorktree, captureWorktreeNow } from "../server/turn-diff/capture.js";
import { getCheckoutDiff } from "./checkout-git.js";

test("tree-to-tree diffs classify files created, deleted, and modified after capture", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "checkout-git-trees-")));
  const repo = join(root, "repo");
  const paseoHome = join(root, "paseo-home");
  mkdirSync(repo);
  execFileSync("git", ["init", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "new-at-capture.txt"), "before\n");
  writeFileSync(join(repo, "deleted-after.txt"), "before\n");

  try {
    const start = await captureWorktree({
      cwd: repo,
      paseoHome,
      serverId: "srv_test",
      captureId: "formerly-untracked",
    });
    expect(start.status).toBe("captured");
    if (start.status !== "captured") throw new Error(start.error);
    writeFileSync(join(repo, "new-at-capture.txt"), "after\n");
    writeFileSync(join(repo, "created-after.txt"), "after\n");
    rmSync(join(repo, "deleted-after.txt"));
    const target = await captureWorktreeNow({ cwd: repo, paseoHome });
    expect(target.status).toBe("captured");
    if (target.status !== "captured") throw new Error(target.error);

    const diff = await getCheckoutDiff(repo, {
      mode: "base",
      baseRef: start.treeOid,
      targetRef: target.treeOid,
      includeUntracked: false,
      includeStructured: true,
    });

    expect(
      diff.structured?.map((file) => ({
        path: file.path,
        isNew: file.isNew,
        isDeleted: file.isDeleted,
        additions: file.additions,
        deletions: file.deletions,
      })),
    ).toEqual([
      {
        path: "created-after.txt",
        isNew: true,
        isDeleted: false,
        additions: 1,
        deletions: 0,
      },
      {
        path: "deleted-after.txt",
        isNew: false,
        isDeleted: true,
        additions: 0,
        deletions: 1,
      },
      {
        path: "new-at-capture.txt",
        isNew: false,
        isDeleted: false,
        additions: 1,
        deletions: 1,
      },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

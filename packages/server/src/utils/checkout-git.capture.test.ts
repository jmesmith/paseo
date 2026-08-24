import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { captureWorktree } from "../server/turn-diff/capture.js";
import { getCheckoutDiff } from "./checkout-git.js";

test("a formerly untracked captured file is modified rather than deleted", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "checkout-git-capture-")));
  const repo = join(root, "repo");
  const paseoHome = join(root, "paseo-home");
  mkdirSync(repo);
  execFileSync("git", ["init", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "new-at-capture.txt"), "before\n");

  try {
    const capture = await captureWorktree({
      cwd: repo,
      paseoHome,
      serverId: "srv_test",
      captureId: "formerly-untracked",
    });
    expect(capture.status).toBe("captured");
    if (capture.status !== "captured") {
      throw new Error(capture.error);
    }
    writeFileSync(join(repo, "new-at-capture.txt"), "after\n");

    const diff = await getCheckoutDiff(repo, {
      mode: "uncommitted",
      capture,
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

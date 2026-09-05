import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { expect, test } from "vitest";
import { captureWorktree } from "./turn-diff/capture.js";
import { WorkspaceGitServiceImpl } from "./workspace-git-service.js";

test("workspace Git diff cache separates tree pairs", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "workspace-git-tree-cache-")));
  const repo = join(root, "repo");
  const paseoHome = join(root, "paseo-home");
  mkdirSync(repo);
  execFileSync("git", ["init", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "captured.txt"), "version one\n");

  const service = new WorkspaceGitServiceImpl({
    logger: pino({ level: "silent" }),
    paseoHome,
  });

  try {
    const first = await captureWorktree({
      cwd: repo,
      paseoHome,
      serverId: "srv_test",
      captureId: "cache-1",
    });
    expect(first.status).toBe("captured");
    if (first.status !== "captured") throw new Error(first.error);
    writeFileSync(join(repo, "captured.txt"), "version two\n");
    const second = await captureWorktree({
      cwd: repo,
      paseoHome,
      serverId: "srv_test",
      captureId: "cache-2",
    });
    expect(second.status).toBe("captured");
    if (second.status !== "captured") throw new Error(second.error);
    writeFileSync(join(repo, "captured.txt"), "version three\n");
    const target = await captureWorktree({
      cwd: repo,
      paseoHome,
      serverId: "srv_test",
      captureId: "cache-target",
    });
    expect(target.status).toBe("captured");
    if (target.status !== "captured") throw new Error(target.error);

    const firstDiff = await service.getCheckoutDiff(repo, {
      mode: "base",
      baseRef: first.treeOid,
      targetRef: target.treeOid,
      includeUntracked: false,
    });
    const secondDiff = await service.getCheckoutDiff(repo, {
      mode: "base",
      baseRef: second.treeOid,
      targetRef: target.treeOid,
      includeUntracked: false,
    });

    expect(firstDiff.diff).toContain("-version one");
    expect(secondDiff.diff).toContain("-version two");
  } finally {
    await service.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

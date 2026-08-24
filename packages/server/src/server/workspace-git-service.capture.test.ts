import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { expect, test } from "vitest";
import { captureWorktree } from "./turn-diff/capture.js";
import { WorkspaceGitServiceImpl } from "./workspace-git-service.js";

test("workspace Git diff cache separates capture trees", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "workspace-git-capture-cache-")));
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
    const firstCapture = await captureWorktree({
      cwd: repo,
      paseoHome,
      serverId: "srv_test",
      captureId: "cache-1",
    });
    expect(firstCapture.status).toBe("captured");
    if (firstCapture.status !== "captured") {
      throw new Error(firstCapture.error);
    }
    writeFileSync(join(repo, "captured.txt"), "version two\n");
    const secondCapture = await captureWorktree({
      cwd: repo,
      paseoHome,
      serverId: "srv_test",
      captureId: "cache-2",
    });
    expect(secondCapture.status).toBe("captured");
    if (secondCapture.status !== "captured") {
      throw new Error(secondCapture.error);
    }
    writeFileSync(join(repo, "captured.txt"), "version three\n");

    const firstDiff = await service.getCheckoutDiff(repo, {
      mode: "uncommitted",
      capture: firstCapture,
    });
    const secondDiff = await service.getCheckoutDiff(repo, {
      mode: "uncommitted",
      capture: secondCapture,
    });

    expect(firstDiff.diff).toContain("-version one");
    expect(secondDiff.diff).toContain("-version two");
  } finally {
    await service.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

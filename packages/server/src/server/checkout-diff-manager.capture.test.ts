import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { expect, test } from "vitest";
import { getCheckoutDiff } from "../utils/checkout-git.js";
import { CheckoutDiffManager, type CheckoutDiffSubscription } from "./checkout-diff-manager.js";
import { captureWorktree } from "./turn-diff/capture.js";

function changedLines(subscription: CheckoutDiffSubscription): Array<["add" | "remove", string]> {
  const lines: Array<["add" | "remove", string]> = [];
  for (const file of subscription.initial.files) {
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.type === "add" || line.type === "remove") {
          lines.push([line.type, line.content]);
        }
      }
    }
  }
  return lines;
}

test("capture trees use separate checkout diff watch targets", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "checkout-diff-captures-")));
  const repo = join(root, "repo");
  const paseoHome = join(root, "paseo-home");
  mkdirSync(repo);
  execFileSync("git", ["init", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "captured.txt"), "version one\n");
  const firstCapture = await captureWorktree({
    cwd: repo,
    paseoHome,
    serverId: "srv_test",
    captureId: "target-1",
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
    captureId: "target-2",
  });
  expect(secondCapture.status).toBe("captured");
  if (secondCapture.status !== "captured") {
    throw new Error(secondCapture.error);
  }
  writeFileSync(join(repo, "captured.txt"), "version three\n");

  const workspaceGitService = {
    getCheckoutDiff(cwd: string, compare: Parameters<typeof getCheckoutDiff>[1]) {
      return getCheckoutDiff(cwd, compare);
    },
    getSnapshot: async () => {
      throw new Error("Unexpected workspace snapshot read");
    },
    peekSnapshot: () => null,
    registerWorkspace: () => ({ unsubscribe: () => {} }),
    requestWorkingTreeWatch: async () => ({ repoRoot: repo, unsubscribe: () => {} }),
  };
  const manager = new CheckoutDiffManager({
    logger: pino({ level: "silent" }),
    paseoHome,
    workspaceGitService,
  });

  try {
    const first = await manager.subscribe(
      { cwd: repo, compare: { mode: "uncommitted", capture: firstCapture } },
      () => {},
    );
    const second = await manager.subscribe(
      { cwd: repo, compare: { mode: "uncommitted", capture: secondCapture } },
      () => {},
    );

    expect(changedLines(first)).toEqual([
      ["remove", "version one"],
      ["add", "version three"],
    ]);
    expect(changedLines(second)).toEqual([
      ["remove", "version two"],
      ["add", "version three"],
    ]);
    expect(manager.getMetrics().checkoutDiffTargetCount).toBe(2);
    first.unsubscribe();
    second.unsubscribe();
  } finally {
    manager.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

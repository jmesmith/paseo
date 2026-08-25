import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { getCheckoutDiff } from "../../../utils/checkout-git.js";
import { CheckoutDiffManager } from "../../checkout-diff-manager.js";
import type { SessionOutboundMessage } from "../../messages.js";
import { createNoopWorkspaceGitService } from "../../test-utils/workspace-git-service-stub.js";
import { ManualBaselineStore } from "../../turn-diff/baseline.js";
import type { WorkspaceGitSnapshotOptions } from "../../workspace-git-service.js";
import { CheckoutSession } from "./checkout-session.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function createGitSnapshot(cwd: string) {
  return {
    cwd,
    git: {
      isGit: true as const,
      repoRoot: cwd,
      mainRepoRoot: cwd,
      currentBranch: null,
      remoteUrl: null,
      isPaseoOwnedWorktree: false as const,
      isDirty: true,
      baseRef: null,
      aheadBehind: null,
      aheadOfOrigin: null,
      behindOfOrigin: null,
      hasRemote: false,
      diffStat: null,
    },
    forge: { featuresEnabled: false, pullRequest: null, error: null },
  };
}

describe("CheckoutSession manual baselines", () => {
  let root: string;
  let repo: string;
  let paseoHome: string;
  let checkout: CheckoutSession;
  let diffManager: CheckoutDiffManager;
  let emitted: SessionOutboundMessage[];
  let snapshotReads: Array<WorkspaceGitSnapshotOptions | undefined>;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "checkout-session-checkpoint-")));
    repo = join(root, "repo");
    paseoHome = join(root, "paseo-home");
    mkdirSync(repo);
    git(repo, ["init", "-b", "main"]);

    const snapshot = createGitSnapshot(repo);
    snapshotReads = [];
    const workspaceGitService = createNoopWorkspaceGitService({
      getSnapshot: async (_cwd, options) => {
        snapshotReads.push(options);
        return snapshot;
      },
      peekSnapshot: () => snapshot,
      getCheckoutDiff: (cwd, compare) => getCheckoutDiff(cwd, compare),
      registerWorkspace: () => ({ unsubscribe: () => undefined }),
      requestWorkingTreeWatch: async () => ({
        repoRoot: repo,
        unsubscribe: () => undefined,
      }),
    });
    diffManager = new CheckoutDiffManager({
      logger: pino({ level: "silent" }),
      paseoHome,
      workspaceGitService,
    });
    emitted = [];
    checkout = new CheckoutSession({
      host: {
        emit: (message) => emitted.push(message),
        emitWorkspaceUpdateForCwd: async () => undefined,
        handleWorkspaceGitBranchSnapshot: () => undefined,
        renameCurrentBranch: async (_cwd, branch) => ({
          previousBranch: null,
          currentBranch: branch,
        }),
      },
      gitMutation: {
        checkoutExistingBranch: async () => ({ source: "local" }),
        notifyGitMutation: async () => undefined,
      },
      workspaceGitService,
      github: {
        id: "test",
        label: "Test",
        capabilities: {},
      },
      checkoutDiffManager: diffManager,
      gitMetadataGenerator: {
        generateCommitMessage: async () => "",
        generatePullRequestText: async () => ({ title: "", body: "" }),
      },
      baselineStore: new ManualBaselineStore(paseoHome),
      turnDiffs: {
        resolveTurn: async () => null,
        subscribeTransitions: () => () => undefined,
      },
      serverId: "srv_test",
      paseoHome,
      worktreesRoot: undefined,
      logger: pino({ level: "silent" }),
    });
  });

  afterEach(() => {
    checkout.cleanup();
    diffManager.dispose();
    rmSync(root, { recursive: true, force: true });
  });

  test("creates a baseline, reports it in status, and diffs a formerly untracked file", async () => {
    writeFileSync(join(repo, "new-at-capture.txt"), "before\n");

    await checkout.handleCheckpointCreateRequest({
      type: "checkout.checkpoint.create.request",
      cwd: repo,
      requestId: "create",
    });

    const createResponse = emitted[0];
    expect(createResponse?.type).toBe("checkout.checkpoint.create.response");
    if (!createResponse || createResponse.type !== "checkout.checkpoint.create.response") {
      throw new Error("Expected checkpoint create response");
    }
    expect(createResponse.payload.error).toBeNull();
    expect(createResponse.payload.treeOid).not.toBeNull();
    expect(createResponse.payload.capturedAt).not.toBeNull();
    if (!createResponse.payload.treeOid || !createResponse.payload.capturedAt) {
      throw new Error("Expected captured baseline identity");
    }
    expect(git(repo, ["show", `${createResponse.payload.treeOid}:new-at-capture.txt`])).toBe(
      "before",
    );
    expect(snapshotReads).toEqual([
      { force: true, includeForge: false, reason: "checkpoint-created" },
    ]);

    await checkout.handleStatusRequest({
      type: "checkout_status_request",
      cwd: repo,
      requestId: "status",
    });

    const statusResponse = emitted[1];
    expect(statusResponse?.type).toBe("checkout_status_response");
    if (!statusResponse || statusResponse.type !== "checkout_status_response") {
      throw new Error("Expected checkout status response");
    }
    expect(statusResponse.payload.checkpointBaseline).toEqual({
      treeOid: createResponse.payload.treeOid,
      capturedAt: createResponse.payload.capturedAt,
    });

    writeFileSync(join(repo, "new-at-capture.txt"), "after\n");
    await checkout.handleSubscribeDiffRequest({
      type: "subscribe_checkout_diff_request",
      subscriptionId: "checkpoint-diff",
      cwd: repo,
      compare: { mode: "checkpoint" },
      requestId: "subscribe",
    });

    const subscribeResponse = emitted[2];
    expect(subscribeResponse?.type).toBe("subscribe_checkout_diff_response");
    if (!subscribeResponse || subscribeResponse.type !== "subscribe_checkout_diff_response") {
      throw new Error("Expected checkout diff subscription response");
    }
    expect(subscribeResponse.payload.baseTreeOid).toBe(createResponse.payload.treeOid);
    expect(
      subscribeResponse.payload.files.map((file) => ({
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
  });

  test("binds a subscription to the requested baseline tree after replacement", async () => {
    const path = join(repo, "race.txt");
    writeFileSync(path, "baseline A\n");
    await checkout.handleCheckpointCreateRequest({
      type: "checkout.checkpoint.create.request",
      cwd: repo,
      requestId: "create-a",
    });
    const firstCreate = emitted[0];
    if (!firstCreate || firstCreate.type !== "checkout.checkpoint.create.response") {
      throw new Error("Expected first checkpoint create response");
    }
    if (!firstCreate.payload.treeOid) {
      throw new Error("Expected first baseline tree");
    }

    await checkout.handleStatusRequest({
      type: "checkout_status_request",
      cwd: repo,
      requestId: "status-a",
    });
    const status = emitted[1];
    if (!status || status.type !== "checkout_status_response") {
      throw new Error("Expected checkout status response");
    }
    expect(status.payload.checkpointBaseline?.treeOid).toBe(firstCreate.payload.treeOid);

    writeFileSync(path, "baseline B\n");
    await checkout.handleCheckpointCreateRequest({
      type: "checkout.checkpoint.create.request",
      cwd: repo,
      requestId: "create-b",
    });
    const replacement = emitted[2];
    if (!replacement || replacement.type !== "checkout.checkpoint.create.response") {
      throw new Error("Expected replacement checkpoint create response");
    }
    expect(replacement.payload.treeOid).not.toBe(firstCreate.payload.treeOid);

    writeFileSync(path, "worktree now\n");
    emitted = [];
    await checkout.handleSubscribeDiffRequest({
      type: "subscribe_checkout_diff_request",
      subscriptionId: "checkpoint-race",
      cwd: repo,
      compare: { mode: "checkpoint", treeOid: firstCreate.payload.treeOid },
      requestId: "subscribe-a",
    });

    const response = emitted[0];
    if (!response || response.type !== "subscribe_checkout_diff_response") {
      throw new Error("Expected checkout diff subscription response");
    }
    expect(response.payload.baseTreeOid).toBe(firstCreate.payload.treeOid);
    expect(response.payload.files).toHaveLength(1);
    const file = response.payload.files[0];
    if (!file) {
      throw new Error("Expected one changed file");
    }
    expect(file.hunks).toHaveLength(1);
    const hunk = file.hunks[0];
    if (!hunk) {
      throw new Error("Expected one diff hunk");
    }
    expect(hunk.lines.map((line) => [line.type, line.content])).toEqual([
      ["header", "@@ -1 +1 @@"],
      ["remove", "baseline A"],
      ["add", "worktree now"],
    ]);
  });

  test("returns a checkout error when the requested baseline tree does not exist", async () => {
    const missingTreeOid = "f".repeat(40);
    await checkout.handleSubscribeDiffRequest({
      type: "subscribe_checkout_diff_request",
      subscriptionId: "missing-tree",
      cwd: repo,
      compare: { mode: "checkpoint", treeOid: missingTreeOid },
      requestId: "subscribe-missing-tree",
    });

    const response = emitted[0];
    if (!response || response.type !== "subscribe_checkout_diff_response") {
      throw new Error("Expected checkout diff subscription response");
    }
    expect(response.payload).toMatchObject({
      subscriptionId: "missing-tree",
      cwd: repo,
      files: [],
      error: {
        code: "UNKNOWN",
        message: expect.stringContaining(`cat-file -e ${missingTreeOid}^{tree}`),
      },
      requestId: "subscribe-missing-tree",
    });
    expect(response.payload.baseTreeOid).toBeUndefined();
  });

  test("returns a subscription error when no baseline exists", async () => {
    await checkout.handleSubscribeDiffRequest({
      type: "subscribe_checkout_diff_request",
      subscriptionId: "missing-baseline",
      cwd: repo,
      compare: { mode: "checkpoint" },
      requestId: "subscribe-missing",
    });

    expect(emitted).toEqual([
      {
        type: "subscribe_checkout_diff_response",
        payload: {
          subscriptionId: "missing-baseline",
          cwd: repo,
          files: [],
          error: { code: "UNKNOWN", message: "No baseline has been set for this checkout" },
          requestId: "subscribe-missing",
        },
      },
    ]);
  });

  test("reports an empty none turn state when an agent has no turn records", async () => {
    await checkout.handleSubscribeDiffRequest({
      type: "subscribe_checkout_diff_request",
      subscriptionId: "turn-diff",
      cwd: repo,
      compare: { mode: "turn", agentId: "agent-1" },
      requestId: "subscribe-turn",
    });

    expect(emitted).toEqual([
      {
        type: "subscribe_checkout_diff_response",
        payload: {
          subscriptionId: "turn-diff",
          cwd: repo,
          files: [],
          error: null,
          turnState: "none",
          requestId: "subscribe-turn",
        },
      },
    ]);
  });

  test("replaces the pinned ref when a new baseline is created", async () => {
    writeFileSync(join(repo, "baseline.txt"), "first\n");
    await checkout.handleCheckpointCreateRequest({
      type: "checkout.checkpoint.create.request",
      cwd: repo,
      requestId: "first",
    });
    writeFileSync(join(repo, "baseline.txt"), "second\n");

    await checkout.handleCheckpointCreateRequest({
      type: "checkout.checkpoint.create.request",
      cwd: repo,
      requestId: "second",
    });

    const refs = git(repo, ["for-each-ref", "--format=%(refname)", "refs/paseo/srv_test"])
      .split("\n")
      .filter(Boolean);
    expect(refs).toHaveLength(1);
  });

  test("clears the baseline record and releases its capture", async () => {
    writeFileSync(join(repo, "baseline.txt"), "captured\n");
    await checkout.handleCheckpointCreateRequest({
      type: "checkout.checkpoint.create.request",
      cwd: repo,
      requestId: "create-before-clear",
    });

    await checkout.handleCheckpointClearRequest({
      type: "checkout.checkpoint.clear.request",
      cwd: repo,
      requestId: "clear",
    });

    expect(emitted[1]).toEqual({
      type: "checkout.checkpoint.clear.response",
      payload: {
        cwd: repo,
        success: true,
        error: null,
        requestId: "clear",
      },
    });
    expect(git(repo, ["for-each-ref", "--format=%(refname)", "refs/paseo/srv_test"])).toBe("");
    expect(snapshotReads).toEqual([
      { force: true, includeForge: false, reason: "checkpoint-created" },
      { force: true, includeForge: false, reason: "checkpoint-cleared" },
    ]);

    await checkout.handleStatusRequest({
      type: "checkout_status_request",
      cwd: repo,
      requestId: "status-after-clear",
    });
    const statusResponse = emitted[2];
    expect(statusResponse?.type).toBe("checkout_status_response");
    if (!statusResponse || statusResponse.type !== "checkout_status_response") {
      throw new Error("Expected checkout status response");
    }
    expect(statusResponse.payload.checkpointBaseline).toBeUndefined();
  });

  test("includes a new baseline in live checkout status updates", async () => {
    writeFileSync(join(repo, "baseline.txt"), "captured\n");
    await checkout.handleCheckpointCreateRequest({
      type: "checkout.checkpoint.create.request",
      cwd: repo,
      requestId: "create-for-update",
    });
    const createResponse = emitted[0];
    if (!createResponse || createResponse.type !== "checkout.checkpoint.create.response") {
      throw new Error("Expected checkpoint create response");
    }

    await checkout.emitStatusUpdate(repo, createGitSnapshot(repo));

    const statusUpdate = emitted[1];
    expect(statusUpdate?.type).toBe("checkout_status_update");
    if (!statusUpdate || statusUpdate.type !== "checkout_status_update") {
      throw new Error("Expected checkout status update");
    }
    expect(statusUpdate.payload.checkpointBaseline).toEqual({
      treeOid: createResponse.payload.treeOid,
      capturedAt: createResponse.payload.capturedAt,
    });
  });

  test("returns a checkout error envelope when capture fails", async () => {
    const notRepo = join(root, "not-a-repo");
    mkdirSync(notRepo);

    await checkout.handleCheckpointCreateRequest({
      type: "checkout.checkpoint.create.request",
      cwd: notRepo,
      requestId: "capture-failed",
    });

    expect(emitted).toEqual([
      {
        type: "checkout.checkpoint.create.response",
        payload: {
          cwd: notRepo,
          treeOid: null,
          capturedAt: null,
          error: {
            code: "UNKNOWN",
            message: expect.stringContaining("not a git repository"),
          },
          requestId: "capture-failed",
        },
      },
    ]);
  });
});

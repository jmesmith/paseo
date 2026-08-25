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
import { TurnDiffService } from "../../turn-diff/lifecycle.js";
import { TurnDiffStore } from "../../turn-diff/store.js";
import { CheckoutSession } from "./checkout-session.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("CheckoutSession turn diffs", () => {
  let root: string;
  let repo: string;
  let paseoHome: string;
  let checkout: CheckoutSession;
  let diffManager: CheckoutDiffManager;
  let turnDiffs: TurnDiffService;
  let emitted: SessionOutboundMessage[];
  let resolveNextEmission: ((message: SessionOutboundMessage) => void) | null;

  beforeEach(async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "checkout-session-turn-diff-")));
    repo = join(root, "repo");
    paseoHome = join(root, "paseo-home");
    mkdirSync(repo);
    git(repo, ["init", "-b", "main"]);
    git(repo, ["config", "user.email", "test@getpaseo.com"]);
    git(repo, ["config", "user.name", "Paseo Test"]);
    writeFileSync(join(repo, "tracked.txt"), "initial\n");
    git(repo, ["add", "tracked.txt"]);
    git(repo, ["-c", "commit.gpgsign=false", "commit", "-m", "initial"]);
    const workspaceGitService = createNoopWorkspaceGitService({
      getCheckoutDiff: (cwd, compare) => getCheckoutDiff(cwd, compare, { paseoHome }),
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
    const store = new TurnDiffStore({ paseoHome, serverId: "srv_test" });
    await store.initialize();
    turnDiffs = new TurnDiffService({
      paseoHome,
      serverId: "srv_test",
      store,
      checkoutDiffManager: diffManager,
      logger: pino({ level: "silent" }),
    });
    emitted = [];
    resolveNextEmission = null;
    checkout = new CheckoutSession({
      host: {
        emit: (message) => {
          emitted.push(message);
          resolveNextEmission?.(message);
          resolveNextEmission = null;
        },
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
      github: { id: "test", label: "Test", capabilities: {} },
      checkoutDiffManager: diffManager,
      gitMetadataGenerator: {
        generateCommitMessage: async () => "",
        generatePullRequestText: async () => ({ title: "", body: "" }),
      },
      baselineStore: new ManualBaselineStore(paseoHome),
      turnDiffs,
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

  test("returns a clean error when turn mode omits agentId", async () => {
    await checkout.handleSubscribeDiffRequest({
      type: "subscribe_checkout_diff_request",
      subscriptionId: "missing-agent",
      cwd: repo,
      compare: { mode: "turn" },
      requestId: "subscribe-missing-agent",
    });

    expect(emitted).toEqual([
      {
        type: "subscribe_checkout_diff_response",
        payload: {
          subscriptionId: "missing-agent",
          cwd: repo,
          files: [],
          error: { code: "UNKNOWN", message: "Turn diff mode requires an agentId" },
          requestId: "subscribe-missing-agent",
        },
      },
    ]);
  });

  test("resolves the latest active turn then snaps the subscription to its end tree", async () => {
    writeFileSync(join(repo, "untracked-at-start.txt"), "before\n");
    const prepared = await turnDiffs.prepareTurn("agent-1", repo);
    expect(prepared).not.toBeNull();
    if (!prepared) throw new Error("Expected prepared turn diff");
    await turnDiffs.bindTurn(prepared, "provider-turn-1");
    writeFileSync(join(repo, "untracked-at-start.txt"), "after\n");

    await checkout.handleSubscribeDiffRequest({
      type: "subscribe_checkout_diff_request",
      subscriptionId: "latest-turn",
      cwd: repo,
      compare: { mode: "turn", agentId: "agent-1" },
      requestId: "subscribe-latest",
    });

    const active = emitted[0];
    expect(active?.type).toBe("subscribe_checkout_diff_response");
    if (!active || active.type !== "subscribe_checkout_diff_response") {
      throw new Error("Expected active turn diff response");
    }
    const startTreeOid = git(repo, [
      "rev-parse",
      `refs/paseo/srv_test/turns/agent-1/${prepared.turnRecordId}/start`,
    ]);
    expect(active.payload.baseTreeOid).toBe(startTreeOid);
    expect(active.payload.turnState).toBe("active");
    expect(
      active.payload.files.map((file) => ({
        path: file.path,
        isNew: file.isNew,
        isDeleted: file.isDeleted,
        additions: file.additions,
        deletions: file.deletions,
      })),
    ).toEqual([
      {
        path: "untracked-at-start.txt",
        isNew: false,
        isDeleted: false,
        additions: 1,
        deletions: 1,
      },
    ]);

    emitted = [];
    const terminalUpdate = new Promise<SessionOutboundMessage>((resolve) => {
      resolveNextEmission = resolve;
    });
    await turnDiffs.finishTurn("agent-1", "provider-turn-1", "completed");
    await terminalUpdate;

    const terminal = emitted[0];
    expect(terminal?.type).toBe("checkout_diff_update");
    if (!terminal || terminal.type !== "checkout_diff_update") {
      throw new Error("Expected terminal turn diff update");
    }
    expect(terminal.payload.baseTreeOid).toBe(startTreeOid);
    expect(terminal.payload.turnState).toBe("completed");
    expect(terminal.payload.files).toEqual(active.payload.files);

    writeFileSync(join(repo, "untracked-at-start.txt"), "changed after terminal\n");
    emitted = [];
    await checkout.handleSubscribeDiffRequest({
      type: "subscribe_checkout_diff_request",
      subscriptionId: "past-turn",
      cwd: repo,
      compare: { mode: "turn", agentId: "agent-1", turnId: prepared.turnRecordId },
      requestId: "subscribe-past",
    });
    const past = emitted[0];
    expect(past?.type).toBe("subscribe_checkout_diff_response");
    if (!past || past.type !== "subscribe_checkout_diff_response") {
      throw new Error("Expected past turn diff response");
    }
    expect(past.payload.baseTreeOid).toBe(startTreeOid);
    expect(past.payload.turnState).toBe("completed");
    expect(past.payload.files).toEqual(active.payload.files);
  });
});

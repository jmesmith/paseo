import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { getCheckoutDiff } from "../../utils/checkout-git.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { AgentManager } from "../agent/agent-manager.js";
import type {
  AgentClient,
  AgentRunResult,
  AgentSession,
  AgentSessionConfig,
  AgentStreamEvent,
} from "../agent/agent-sdk-types.js";
import { TurnDiffService } from "./turn-diff-service.js";
import { TurnDiffStore } from "./turn-diff-store.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

const capabilities = {
  supportsStreaming: false,
  supportsSessionPersistence: true,
  supportsSessionListing: false,
  supportsDynamicModes: false,
  supportsMcpServers: false,
  supportsReasoningStream: false,
  supportsToolInvocations: false,
} as const;

class EditingSession implements AgentSession {
  readonly provider = "codex" as const;
  readonly capabilities = capabilities;
  private readonly subscribers = new Set<(event: AgentStreamEvent) => void>();
  private turnNumber = 0;
  private currentTurnId = "provider-turn-0";

  constructor(
    private readonly edit: () => void,
    private readonly completes = true,
    private readonly startError?: Error,
  ) {}

  async run(): Promise<AgentRunResult> {
    return { sessionId: "session-1", finalText: "", timeline: [] };
  }

  async startTurn(): Promise<{ turnId: string }> {
    if (this.startError) throw this.startError;
    this.turnNumber += 1;
    this.currentTurnId = `provider-turn-${this.turnNumber}`;
    const turnId = this.currentTurnId;
    this.edit();
    if (this.completes) {
      setTimeout(() => {
        this.emit({ type: "turn_completed", provider: this.provider, turnId });
      }, 0);
    }
    return { turnId };
  }

  subscribe(listener: (event: AgentStreamEvent) => void): () => void {
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}

  async getRuntimeInfo() {
    return { provider: this.provider, sessionId: "session-1", model: null, modeId: null };
  }

  async getAvailableModes() {
    return [];
  }

  async getCurrentMode() {
    return null;
  }

  async setMode(): Promise<void> {}

  getPendingPermissions() {
    return [];
  }

  async respondToPermission(): Promise<void> {}

  describePersistence() {
    return { provider: this.provider, sessionId: "session-1" };
  }

  async interrupt(): Promise<void> {
    this.emit({ type: "turn_canceled", provider: this.provider, turnId: this.currentTurnId });
  }

  async close(): Promise<void> {}

  private emit(event: AgentStreamEvent): void {
    for (const listener of this.subscribers) listener(event);
  }
}

class EditingClient implements AgentClient {
  readonly provider = "codex" as const;
  readonly capabilities = capabilities;

  constructor(private readonly create: (config: AgentSessionConfig) => AgentSession) {}

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    return this.create(config);
  }
}

class PendingStartSession extends EditingSession {
  readonly startCalled: Promise<void>;
  private resolveStartCalled!: () => void;

  constructor(private readonly startGate: Promise<void>) {
    super(() => undefined, false);
    this.startCalled = new Promise((resolve) => {
      this.resolveStartCalled = resolve;
    });
  }

  override async startTurn(): Promise<{ turnId: string }> {
    this.resolveStartCalled();
    await this.startGate;
    return { turnId: "provider-turn-1" };
  }

  override async interrupt(): Promise<void> {}
}

describe("turn diff AgentManager integration", () => {
  let root: string;
  let repo: string;
  let paseoHome: string;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "turn-diff-service-")));
    repo = join(root, "repo");
    paseoHome = join(root, "paseo-home");
    mkdirSync(repo, { recursive: true });
    git(repo, ["init", "-b", "main"]);
    git(repo, ["config", "user.email", "test@getpaseo.com"]);
    git(repo, ["config", "user.name", "Paseo Test"]);
    writeFileSync(join(repo, "tracked.txt"), "initial\n");
    git(repo, ["add", "tracked.txt"]);
    git(repo, ["-c", "commit.gpgsign=false", "commit", "-m", "initial"]);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("freezes only edits made after the foreground turn starts", async () => {
    writeFileSync(join(repo, "before-turn.txt"), "already dirty\n");
    const store = new TurnDiffStore({ paseoHome, serverId: "srv_test" });
    await store.initialize();
    const service = new TurnDiffService({
      paseoHome,
      serverId: "srv_test",
      store,
      checkoutDiffManager: { scheduleRefreshForCwd: () => {} },
      workspaceGitService: {
        getCheckoutDiff: (cwd, compare) => getCheckoutDiff(cwd, compare, { paseoHome }),
      },
      logger: createTestLogger(),
    });
    const client = new EditingClient(
      () =>
        new EditingSession(() => {
          writeFileSync(join(repo, "tracked.txt"), "changed during turn\n");
          writeFileSync(join(repo, "during-turn.txt"), "created during turn\n");
        }),
    );
    const manager = new AgentManager({
      clients: { codex: client },
      turnDiffService: service,
      logger: createTestLogger(),
    });
    const agent = await manager.createAgent({ provider: "codex", cwd: repo }, undefined, {
      workspaceId: undefined,
    });

    await manager.runAgent(agent.id, "edit files");
    await manager.flush();

    const resolved = await service.resolveTurn(agent.id);
    expect(resolved?.kind).toBe("frozen");
    if (!resolved || resolved.kind !== "frozen") throw new Error("Expected frozen turn diff");
    expect(resolved.files.map((file) => file.path)).toEqual(["during-turn.txt", "tracked.txt"]);
  });

  test("freezes in-turn edits even when the provider commits them before terminal", async () => {
    const store = new TurnDiffStore({ paseoHome, serverId: "srv_test" });
    await store.initialize();
    const service = new TurnDiffService({
      paseoHome,
      serverId: "srv_test",
      store,
      checkoutDiffManager: { scheduleRefreshForCwd: () => {} },
      workspaceGitService: {
        getCheckoutDiff: (cwd, compare) => getCheckoutDiff(cwd, compare, { paseoHome }),
      },
      logger: createTestLogger(),
    });
    const client = new EditingClient(
      () =>
        new EditingSession(() => {
          writeFileSync(join(repo, "tracked.txt"), "committed during turn\n");
          git(repo, ["add", "tracked.txt"]);
          git(repo, ["-c", "commit.gpgsign=false", "commit", "-m", "during turn"]);
        }),
    );
    const manager = new AgentManager({
      clients: { codex: client },
      turnDiffService: service,
      logger: createTestLogger(),
    });
    const agent = await manager.createAgent({ provider: "codex", cwd: repo }, undefined, {
      workspaceId: undefined,
    });

    await manager.runAgent(agent.id, "edit and commit");
    await manager.flush();

    const resolved = await service.resolveTurn(agent.id);
    expect(resolved?.kind).toBe("frozen");
    if (!resolved || resolved.kind !== "frozen") throw new Error("Expected frozen turn diff");
    expect(resolved.files.map((file) => file.path)).toEqual(["tracked.txt"]);
    const changedLines = resolved.files[0]?.hunks
      .flatMap((hunk) => hunk.lines)
      .filter((line) => line.type === "add" || line.type === "remove");
    expect(changedLines?.map((line) => line.content)).toEqual(["initial", "committed during turn"]);
  });

  test("starts the next turn from the worktree state frozen by the prior turn", async () => {
    const store = new TurnDiffStore({ paseoHome, serverId: "srv_test" });
    await store.initialize();
    const service = new TurnDiffService({
      paseoHome,
      serverId: "srv_test",
      store,
      checkoutDiffManager: { scheduleRefreshForCwd: () => {} },
      workspaceGitService: {
        getCheckoutDiff: (cwd, compare) => getCheckoutDiff(cwd, compare, { paseoHome }),
      },
      logger: createTestLogger(),
    });
    let editNumber = 0;
    const session = new EditingSession(() => {
      editNumber += 1;
      writeFileSync(join(repo, "tracked.txt"), `turn ${editNumber}\n`);
    });
    const manager = new AgentManager({
      clients: { codex: new EditingClient(() => session) },
      turnDiffService: service,
      logger: createTestLogger(),
    });
    const agent = await manager.createAgent({ provider: "codex", cwd: repo }, undefined, {
      workspaceId: undefined,
    });

    await manager.runAgent(agent.id, "first edit");
    await manager.flush();
    await manager.runAgent(agent.id, "second edit");
    await manager.flush();

    const turns = await service.listTurns(agent.id);
    expect(turns).toHaveLength(2);
    const second = await service.resolveTurn(agent.id, turns[0]?.turnRecordId);
    expect(second?.kind).toBe("frozen");
    if (!second || second.kind !== "frozen") throw new Error("Expected second frozen turn diff");
    expect(
      second.files[0]?.hunks
        .flatMap((hunk) => hunk.lines)
        .filter((line) => line.type === "add" || line.type === "remove")
        .map((line) => line.content),
    ).toEqual(["turn 1", "turn 2"]);
  });

  test("abandons a canceled foreground turn without freezing a result", async () => {
    const store = new TurnDiffStore({ paseoHome, serverId: "srv_test" });
    await store.initialize();
    const service = new TurnDiffService({
      paseoHome,
      serverId: "srv_test",
      store,
      checkoutDiffManager: { scheduleRefreshForCwd: () => {} },
      workspaceGitService: {
        getCheckoutDiff: (cwd, compare) => getCheckoutDiff(cwd, compare, { paseoHome }),
      },
      logger: createTestLogger(),
    });
    const client = new EditingClient(
      () =>
        new EditingSession(() => {
          writeFileSync(join(repo, "tracked.txt"), "changed before cancel\n");
        }, false),
    );
    const manager = new AgentManager({
      clients: { codex: client },
      turnDiffService: service,
      logger: createTestLogger(),
    });
    const agent = await manager.createAgent({ provider: "codex", cwd: repo }, undefined, {
      workspaceId: undefined,
    });
    const events = manager.streamAgent(agent.id, "edit until canceled");
    const consume = (async () => {
      for await (const _event of events) {
      }
    })();
    await manager.waitForAgentRunStart(agent.id);

    expect(await manager.cancelAgentRun(agent.id)).toEqual({ status: "settled" });
    await consume;
    await manager.flush();

    const resolved = await service.resolveTurn(agent.id);
    expect(resolved).toMatchObject({
      kind: "unavailable",
      record: { outcome: "abandoned", completedAt: expect.any(String), resultPath: null },
    });
  });

  test("keeps a pending canceled turn as abandoned when startTurn resolves late", async () => {
    const store = new TurnDiffStore({ paseoHome, serverId: "srv_test" });
    await store.initialize();
    const service = new TurnDiffService({
      paseoHome,
      serverId: "srv_test",
      store,
      checkoutDiffManager: { scheduleRefreshForCwd: () => {} },
      workspaceGitService: {
        getCheckoutDiff: (cwd, compare) => getCheckoutDiff(cwd, compare, { paseoHome }),
      },
      logger: createTestLogger(),
    });
    let releaseStart!: () => void;
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const session = new PendingStartSession(startGate);
    const manager = new AgentManager({
      clients: { codex: new EditingClient(() => session) },
      turnDiffService: service,
      logger: createTestLogger(),
    });
    const agent = await manager.createAgent({ provider: "codex", cwd: repo }, undefined, {
      workspaceId: undefined,
    });
    const events = manager.streamAgent(agent.id, "wait before starting");
    const consume = (async () => {
      try {
        for await (const _event of events) {
        }
        return null;
      } catch (error) {
        return error;
      }
    })();
    await session.startCalled;

    await expect(manager.cancelAgentRun(agent.id)).resolves.toEqual({ status: "settled" });
    releaseStart();
    await expect(consume).resolves.toBeInstanceOf(Error);
    await manager.flush();

    expect(await service.resolveTurn(agent.id)).toMatchObject({
      kind: "unavailable",
      record: { outcome: "abandoned", completedAt: expect.any(String), resultPath: null },
    });
  });

  test("runs the prompt and records captureFailed when start capture times out", async () => {
    const store = new TurnDiffStore({ paseoHome, serverId: "srv_test" });
    await store.initialize();
    const service = new TurnDiffService({
      paseoHome,
      serverId: "srv_test",
      store,
      checkoutDiffManager: { scheduleRefreshForCwd: () => {} },
      workspaceGitService: {
        getCheckoutDiff: (cwd, compare) => getCheckoutDiff(cwd, compare, { paseoHome }),
      },
      captureTimeoutMs: 0,
      logger: createTestLogger(),
    });
    const client = new EditingClient(
      () =>
        new EditingSession(() => {
          writeFileSync(join(repo, "prompt-ran.txt"), "yes\n");
        }),
    );
    const manager = new AgentManager({
      clients: { codex: client },
      turnDiffService: service,
      logger: createTestLogger(),
    });
    const agent = await manager.createAgent({ provider: "codex", cwd: repo }, undefined, {
      workspaceId: undefined,
    });

    await expect(manager.runAgent(agent.id, "keep going")).resolves.toMatchObject({
      sessionId: "session-1",
    });
    await manager.flush();

    expect(git(repo, ["status", "--porcelain=v1", "--", "prompt-ran.txt"])).toBe(
      "?? prompt-ran.txt",
    );
    expect(await service.resolveTurn(agent.id)).toMatchObject({
      kind: "unavailable",
      record: { outcome: "captureFailed", completedAt: expect.any(String), startTree: null },
    });
  });

  test("abandons an active turn when its agent runtime closes without a terminal event", async () => {
    const store = new TurnDiffStore({ paseoHome, serverId: "srv_test" });
    await store.initialize();
    const service = new TurnDiffService({
      paseoHome,
      serverId: "srv_test",
      store,
      checkoutDiffManager: { scheduleRefreshForCwd: () => {} },
      workspaceGitService: {
        getCheckoutDiff: (cwd, compare) => getCheckoutDiff(cwd, compare, { paseoHome }),
      },
      logger: createTestLogger(),
    });
    const client = new EditingClient(() => new EditingSession(() => undefined, false));
    const manager = new AgentManager({
      clients: { codex: client },
      turnDiffService: service,
      logger: createTestLogger(),
    });
    const agent = await manager.createAgent({ provider: "codex", cwd: repo }, undefined, {
      workspaceId: undefined,
    });
    const events = manager.streamAgent(agent.id, "stay active");
    const consume = (async () => {
      for await (const _event of events) {
      }
    })();
    await manager.waitForAgentRunStart(agent.id);

    await manager.closeAgent(agent.id);
    await consume;
    await manager.flush();

    expect(await service.resolveTurn(agent.id)).toMatchObject({
      kind: "unavailable",
      record: { outcome: "abandoned", completedAt: expect.any(String) },
    });
  });

  test("discards the provisional capture when the provider rejects startTurn", async () => {
    const store = new TurnDiffStore({ paseoHome, serverId: "srv_test" });
    await store.initialize();
    const service = new TurnDiffService({
      paseoHome,
      serverId: "srv_test",
      store,
      checkoutDiffManager: { scheduleRefreshForCwd: () => {} },
      workspaceGitService: {
        getCheckoutDiff: (cwd, compare) => getCheckoutDiff(cwd, compare, { paseoHome }),
      },
      logger: createTestLogger(),
    });
    const client = new EditingClient(
      () => new EditingSession(() => undefined, false, new Error("provider rejected turn")),
    );
    const manager = new AgentManager({
      clients: { codex: client },
      turnDiffService: service,
      logger: createTestLogger(),
    });
    const agent = await manager.createAgent({ provider: "codex", cwd: repo }, undefined, {
      workspaceId: undefined,
    });

    await expect(manager.runAgent(agent.id, "reject this")).rejects.toThrow(
      "provider rejected turn",
    );
    await manager.flush();

    expect(await service.listTurns(agent.id)).toEqual([]);
    expect(git(repo, ["for-each-ref", "--format=%(refname)", "refs/paseo/srv_test"])).toBe("");
  });
});

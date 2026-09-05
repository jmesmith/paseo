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
import { TurnDiffService, type TurnDiffTerminalOutcome } from "./lifecycle.js";
import { TURN_DIFF_RETENTION_MS, TurnDiffStore } from "./store.js";
import { buildPaseoCaptureRefName, captureWorktree, resolveWorktreeIdentity } from "./capture.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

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
  private readonly turnStarts = new Map<number, Deferred<string>>();
  private turnNumber = 0;
  private currentTurnId = "provider-turn-0";

  constructor(
    private readonly edit: () => void,
    private readonly startError?: Error,
  ) {}

  async run(): Promise<AgentRunResult> {
    return { sessionId: "session-1", finalText: "", timeline: [] };
  }

  async startTurn(): Promise<{ turnId: string }> {
    if (this.startError) throw this.startError;
    this.turnNumber += 1;
    this.currentTurnId = `provider-turn-${this.turnNumber}`;
    this.edit();
    this.turnStart(this.turnNumber).resolve(this.currentTurnId);
    return { turnId: this.currentTurnId };
  }

  waitForTurnStart(turnNumber: number): Promise<string> {
    return this.turnStart(turnNumber).promise;
  }

  get startCount(): number {
    return this.turnNumber;
  }

  finishTurn(outcome: TurnDiffTerminalOutcome = "completed"): void {
    if (outcome === "completed") {
      this.emit({ type: "turn_completed", provider: this.provider, turnId: this.currentTurnId });
      return;
    }
    if (outcome === "failed") {
      this.emit({
        type: "turn_failed",
        provider: this.provider,
        turnId: this.currentTurnId,
        error: "provider failed",
      });
      return;
    }
    this.emit({
      type: "turn_canceled",
      provider: this.provider,
      turnId: this.currentTurnId,
      reason: "interrupted",
    });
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
    this.finishTurn("canceled");
  }

  async close(): Promise<void> {}

  private turnStart(turnNumber: number): Deferred<string> {
    const existing = this.turnStarts.get(turnNumber);
    if (existing) return existing;
    const created = deferred<string>();
    this.turnStarts.set(turnNumber, created);
    return created;
  }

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

describe("turn diff AgentManager integration", () => {
  let root: string;
  let repo: string;
  let paseoHome: string;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "turn-diff-lifecycle-")));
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

  async function createHarness(
    session: AgentSession,
    options?: {
      captureTimeoutMs?: number;
      captureWorktree?: typeof captureWorktree;
      now?: () => Date;
    },
  ) {
    const store = new TurnDiffStore({
      paseoHome,
      serverId: "srv_test",
      ...(options?.now ? { now: options.now } : {}),
    });
    await store.initialize();
    const service = new TurnDiffService({
      paseoHome,
      serverId: "srv_test",
      store,
      checkoutDiffManager: { scheduleRefreshForCwd: () => {} },
      ...(options?.captureTimeoutMs === undefined
        ? {}
        : { captureTimeoutMs: options.captureTimeoutMs }),
      ...(options?.captureWorktree ? { captureWorktree: options.captureWorktree } : {}),
      ...(options?.now ? { now: options.now } : {}),
      logger: createTestLogger(),
    });
    const manager = new AgentManager({
      clients: { codex: new EditingClient(() => session) },
      turnDiffService: service,
      logger: createTestLogger(),
    });
    const agent = await manager.createAgent({ provider: "codex", cwd: repo }, undefined, {
      workspaceId: undefined,
    });
    return { manager, service, store, agent };
  }

  async function runAndFinish(input: {
    manager: AgentManager;
    agentId: string;
    session: EditingSession;
    prompt: string;
    turnNumber?: number;
    outcome?: TurnDiffTerminalOutcome;
  }): Promise<void> {
    const run = input.manager.runAgent(input.agentId, input.prompt);
    await input.session.waitForTurnStart(input.turnNumber ?? 1);
    await input.manager.waitForAgentRunStart(input.agentId);
    input.session.finishTurn(input.outcome);
    if (input.outcome === "failed") {
      await expect(run).rejects.toThrow("provider failed");
    } else {
      await run;
    }
    await input.manager.flush();
  }

  async function terminalFiles(service: TurnDiffService, agentId: string, turnRecordId?: string) {
    const resolved = await service.resolveTurn(agentId, turnRecordId);
    expect(resolved?.kind).toBe("terminal");
    if (!resolved || resolved.kind !== "terminal") throw new Error("Expected terminal turn diff");
    const diff = await getCheckoutDiff(repo, {
      mode: "base",
      baseRef: resolved.startTree,
      targetRef: resolved.endTree,
      includeUntracked: false,
      includeStructured: true,
    });
    return { resolved, files: diff.structured ?? [] };
  }

  test("captures only edits made after the foreground turn starts", async () => {
    writeFileSync(join(repo, "before-turn.txt"), "already dirty\n");
    const session = new EditingSession(() => {
      writeFileSync(join(repo, "tracked.txt"), "changed during turn\n");
      writeFileSync(join(repo, "during-turn.txt"), "created during turn\n");
    });
    const { manager, service, agent } = await createHarness(session);

    await runAndFinish({ manager, agentId: agent.id, session, prompt: "edit files" });

    const { files } = await terminalFiles(service, agent.id);
    expect(files.map((file) => file.path)).toEqual(["during-turn.txt", "tracked.txt"]);
  });

  test("captures in-turn edits committed before terminal", async () => {
    const session = new EditingSession(() => {
      writeFileSync(join(repo, "tracked.txt"), "committed during turn\n");
      git(repo, ["add", "tracked.txt"]);
      git(repo, ["-c", "commit.gpgsign=false", "commit", "-m", "during turn"]);
    });
    const { manager, service, agent } = await createHarness(session);

    await runAndFinish({ manager, agentId: agent.id, session, prompt: "edit and commit" });

    const { files } = await terminalFiles(service, agent.id);
    expect(files.map((file) => file.path)).toEqual(["tracked.txt"]);
    expect(
      files[0]?.hunks
        .flatMap((hunk) => hunk.lines)
        .filter((line) => line.type === "add" || line.type === "remove")
        .map((line) => line.content),
    ).toEqual(["initial", "committed during turn"]);
  });

  test("starts the next turn from the end tree of the prior turn", async () => {
    let editNumber = 0;
    const session = new EditingSession(() => {
      editNumber += 1;
      writeFileSync(join(repo, "tracked.txt"), `turn ${editNumber}\n`);
    });
    const { manager, service, agent } = await createHarness(session);

    await runAndFinish({ manager, agentId: agent.id, session, prompt: "first", turnNumber: 1 });
    await runAndFinish({ manager, agentId: agent.id, session, prompt: "second", turnNumber: 2 });

    const turns = await service.listTurns(agent.id);
    const { files } = await terminalFiles(service, agent.id, turns[0]?.turnRecordId);
    expect(
      files[0]?.hunks
        .flatMap((hunk) => hunk.lines)
        .filter((line) => line.type === "add" || line.type === "remove")
        .map((line) => line.content),
    ).toEqual(["turn 1", "turn 2"]);
  });

  test.each(["completed", "failed", "canceled"] as const)(
    "captures an end tree for a %s turn",
    async (outcome) => {
      const session = new EditingSession(() => {
        writeFileSync(join(repo, "tracked.txt"), `${outcome}\n`);
      });
      const { manager, service, agent } = await createHarness(session);

      await runAndFinish({ manager, agentId: agent.id, session, prompt: outcome, outcome });

      const { resolved, files } = await terminalFiles(service, agent.id);
      expect(resolved.record.outcome).toBe(outcome);
      expect(files.map((file) => file.path)).toEqual(["tracked.txt"]);
    },
  );

  test("steer-or-replace replaces a pending run during the start capture", async () => {
    const captureFinished = deferred<void>();
    const releaseFirstCapture = deferred<void>();
    let holdFirstStart = true;
    const captureAdapter: typeof captureWorktree = async (input) => {
      const result = await captureWorktree(input);
      if (input.purpose === "start" && holdFirstStart) {
        holdFirstStart = false;
        captureFinished.resolve();
        await releaseFirstCapture.promise;
      }
      return result;
    };
    const session = new EditingSession(() => undefined);
    const { manager, service, agent } = await createHarness(session, {
      captureWorktree: captureAdapter,
    });
    const initial = manager.streamAgent(agent.id, "initial");
    const consumeInitial = (async () => {
      try {
        for await (const _event of initial) {
        }
        return null;
      } catch (error) {
        return error;
      }
    })();
    await captureFinished.promise;

    const dispatch = await manager.steerOrReplaceActiveTurn(agent.id, "replacement");
    expect(dispatch.status).toBe("replaced");
    if (dispatch.status !== "replaced") throw new Error("Expected pending run replacement");
    expect(session.startCount).toBe(0);

    releaseFirstCapture.resolve();
    await expect(consumeInitial).resolves.toBeInstanceOf(Error);
    const consumeReplacement = (async () => {
      for await (const _event of dispatch.iterator) {
      }
    })();
    await session.waitForTurnStart(1);
    await manager.waitForAgentRunStart(agent.id);
    session.finishTurn();
    await consumeReplacement;
    await manager.flush();

    expect(session.startCount).toBe(1);
    expect((await service.listTurns(agent.id)).map((record) => record.outcome).sort()).toEqual([
      "abandoned",
      "completed",
    ]);
  });

  test("keeps a still-pending canceled turn abandoned", async () => {
    const session = new EditingSession(() => undefined);
    const { service, agent } = await createHarness(session);
    const prepared = await service.prepareTurn(agent.id, repo);
    expect(prepared).not.toBeNull();
    await service.abandonTurn(agent.id);

    expect(await service.resolveTurn(agent.id)).toMatchObject({
      kind: "unavailable",
      record: { outcome: "abandoned", completedAt: expect.any(String), endTree: null },
    });
  });

  test("runs the prompt and records the start capture failure reason", async () => {
    const session = new EditingSession(() => {
      writeFileSync(join(repo, "prompt-ran.txt"), "yes\n");
    });
    const { manager, service, agent } = await createHarness(session, { captureTimeoutMs: 0 });

    await runAndFinish({ manager, agentId: agent.id, session, prompt: "keep going" });

    expect(git(repo, ["status", "--porcelain=v1", "--", "prompt-ran.txt"])).toBe(
      "?? prompt-ran.txt",
    );
    expect(await service.resolveTurn(agent.id)).toMatchObject({
      kind: "unavailable",
      record: {
        outcome: "captureFailed",
        completedAt: expect.any(String),
        startTree: null,
        captureFailureReason: "timeout_queued",
      },
    });
  });

  test("settles an identity-resolved queued start timeout without capturing an end tree", async () => {
    let nowMs = Date.parse("2026-01-01T00:00:00.000Z");
    let endCaptureCalls = 0;
    const captureAdapter: typeof captureWorktree = async (input) => {
      if (input.purpose !== "start") {
        endCaptureCalls += 1;
        return captureWorktree(input);
      }
      const identity = await resolveWorktreeIdentity(input.cwd);
      await input.onPhase?.({
        phase: "identity_resolved",
        refName: buildPaseoCaptureRefName(input.serverId, input.captureId),
        treeOid: null,
        ...identity,
      });
      return {
        status: "failed",
        reason: "timeout_queued",
        error: "Turn diff capture timed out while queued",
        captureStartedAt: nowMs,
        captureCompletedAt: nowMs,
      };
    };
    const session = new EditingSession(() => {
      writeFileSync(join(repo, "prompt-ran.txt"), "yes\n");
    });
    const { manager, service, agent } = await createHarness(session, {
      captureWorktree: captureAdapter,
      now: () => new Date(nowMs),
    });

    await runAndFinish({ manager, agentId: agent.id, session, prompt: "keep going" });

    const identity = await resolveWorktreeIdentity(repo);
    expect(endCaptureCalls).toBe(0);
    expect(await service.resolveTurn(agent.id)).toMatchObject({
      kind: "unavailable",
      record: {
        gitCommonDir: identity.gitCommonDir,
        worktreeRoot: identity.worktreeRoot,
        outcome: "captureFailed",
        completedAt: "2026-01-01T00:00:00.000Z",
        startTree: null,
        endTree: null,
        captureFailureReason: "timeout_queued",
      },
    });
    expect(git(repo, ["for-each-ref", "--format=%(refname)", "refs/paseo/srv_test"])).toBe("");

    nowMs += TURN_DIFF_RETENTION_MS + 1;
    const restartedStore = new TurnDiffStore({
      paseoHome,
      serverId: "srv_test",
      now: () => new Date(nowMs),
    });
    await restartedStore.initialize();
    expect(await restartedStore.listForAgent(agent.id)).toEqual([]);
  });

  test("abandons an active turn when its agent runtime closes", async () => {
    const session = new EditingSession(() => undefined);
    const { manager, service, agent } = await createHarness(session);
    const events = manager.streamAgent(agent.id, "stay active");
    const consume = (async () => {
      for await (const _event of events) {
      }
    })();
    await session.waitForTurnStart(1);
    await manager.waitForAgentRunStart(agent.id);

    await manager.closeAgent(agent.id);
    await consume;
    await manager.flush();

    expect(await service.resolveTurn(agent.id)).toMatchObject({
      kind: "unavailable",
      record: { outcome: "abandoned", completedAt: expect.any(String), endTree: null },
    });
  });

  test("discards the start ref when the provider rejects startTurn", async () => {
    const session = new EditingSession(() => undefined, new Error("provider rejected turn"));
    const { manager, service, agent } = await createHarness(session);

    await expect(manager.runAgent(agent.id, "reject this")).rejects.toThrow(
      "provider rejected turn",
    );
    await manager.flush();

    expect(await service.listTurns(agent.id)).toEqual([]);
    expect(git(repo, ["for-each-ref", "--format=%(refname)", "refs/paseo/srv_test"])).toBe("");
  });
});

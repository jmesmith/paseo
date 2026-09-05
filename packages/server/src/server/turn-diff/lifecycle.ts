import { randomUUID } from "node:crypto";
import type pino from "pino";
import {
  captureWorktree,
  releaseWorktreeCapture,
  type WorktreeCapture,
  type WorktreeIdentity,
} from "./capture.js";
import { TurnDiffStore, turnCaptureId, type TurnDiffRecord } from "./store.js";

export interface TurnDiffRefreshTarget {
  scheduleRefreshForCwd(cwd: string): void;
}

export interface PreparedTurnDiff {
  agentId: string;
  turnRecordId: string;
}

export type ResolvedTurnDiff =
  | { kind: "active"; record: TurnDiffRecord; startTree: string }
  | { kind: "terminal"; record: TurnDiffRecord; startTree: string; endTree: string }
  | { kind: "unavailable"; record: TurnDiffRecord; error: string };

interface ActiveTurnDiff {
  agentId: string;
  cwd: string;
  turnRecordId: string;
  providerTurnId: string | null;
}

export interface TurnDiffServiceOptions {
  paseoHome: string;
  serverId: string;
  store: TurnDiffStore;
  checkoutDiffManager: TurnDiffRefreshTarget;
  logger: pino.Logger;
  idFactory?: () => string;
  now?: () => Date;
  captureTimeoutMs?: number;
  captureWorktree?: typeof captureWorktree;
}

export interface TurnDiffTransition {
  agentId: string;
  cwd: string;
}

export type TurnDiffTerminalOutcome = "completed" | "failed" | "canceled";

export class TurnDiffService {
  private readonly paseoHome: string;
  private readonly serverId: string;
  private readonly store: TurnDiffStore;
  private readonly checkoutDiffManager: TurnDiffRefreshTarget;
  private readonly logger: pino.Logger;
  private readonly idFactory: () => string;
  private readonly now: () => Date;
  private readonly captureTimeoutMs: number | undefined;
  private readonly capture: typeof captureWorktree;
  private readonly activeByAgent = new Map<string, ActiveTurnDiff>();
  private readonly transitionListeners = new Set<(transition: TurnDiffTransition) => void>();

  constructor(options: TurnDiffServiceOptions) {
    this.paseoHome = options.paseoHome;
    this.serverId = options.serverId;
    this.store = options.store;
    this.checkoutDiffManager = options.checkoutDiffManager;
    this.logger = options.logger.child({ module: "turn-diff-lifecycle" });
    this.idFactory = options.idFactory ?? randomUUID;
    this.now = options.now ?? (() => new Date());
    this.captureTimeoutMs = options.captureTimeoutMs;
    this.capture = options.captureWorktree ?? captureWorktree;
  }

  async prepareTurn(agentId: string, cwd: string): Promise<PreparedTurnDiff | null> {
    const turnRecordId = this.idFactory();
    const startedAt = this.now().toISOString();
    let captureIdentity: WorktreeIdentity | null = null;
    const capture = await this.capture({
      cwd,
      paseoHome: this.paseoHome,
      serverId: this.serverId,
      captureId: turnCaptureId(agentId, turnRecordId, "start"),
      purpose: "start",
      ...(this.captureTimeoutMs === undefined ? {} : { timeoutMs: this.captureTimeoutMs }),
      onPhase: async (phase) => {
        captureIdentity = {
          worktreeRoot: phase.worktreeRoot,
          gitCommonDir: phase.gitCommonDir,
        };
      },
    });
    try {
      if (capture.status === "captured") {
        await this.store.createCapturedTurn({ turnRecordId, agentId, startedAt, capture });
      } else {
        const failedIdentity = captureIdentity ?? { worktreeRoot: cwd, gitCommonDir: cwd };
        await this.store.createCaptureFailed({
          turnRecordId,
          agentId,
          startedAt,
          ...failedIdentity,
          reason: capture.reason,
        });
        this.logger.warn(
          { agentId, reason: capture.reason, error: capture.error },
          "Turn diff capture failed open",
        );
      }
      this.activeByAgent.set(agentId, {
        agentId,
        cwd,
        turnRecordId,
        providerTurnId: null,
      });
      this.notifyTransition({ agentId, cwd });
      return { agentId, turnRecordId };
    } catch (error) {
      if (capture.status === "captured") {
        await releaseWorktreeCapture(capture).catch((cleanupError) => {
          this.logger.warn(
            { err: cleanupError, agentId, turnRecordId },
            "Failed to release unrecorded turn capture",
          );
        });
      }
      this.logger.warn({ err: error, agentId }, "Turn diff preparation failed open");
      return null;
    }
  }

  async bindTurn(prepared: PreparedTurnDiff | null, providerTurnId: string): Promise<void> {
    if (!prepared) return;
    const active = this.activeByAgent.get(prepared.agentId);
    if (!active || active.turnRecordId !== prepared.turnRecordId) return;
    active.providerTurnId = providerTurnId;
    try {
      await this.store.bindProviderTurn(prepared.turnRecordId, providerTurnId);
    } catch (error) {
      this.logger.warn({ err: error, ...prepared }, "Failed to bind provider turn diff identity");
    }
  }

  async discardPreparedTurn(prepared: PreparedTurnDiff | null): Promise<void> {
    if (!prepared) return;
    const active = this.activeByAgent.get(prepared.agentId);
    if (active?.turnRecordId === prepared.turnRecordId) {
      this.activeByAgent.delete(prepared.agentId);
    }
    try {
      await this.store.discard(prepared.turnRecordId);
    } catch (error) {
      this.logger.warn({ err: error, ...prepared }, "Failed to discard rejected turn diff");
    }
    if (active) this.notifyTransition({ agentId: active.agentId, cwd: active.cwd });
  }

  finishTurn(
    agentId: string,
    providerTurnId: string,
    outcome: TurnDiffTerminalOutcome,
  ): Promise<void> {
    const active = this.takeActive(agentId, providerTurnId);
    if (!active) return Promise.resolve();
    return this.captureTerminalTree(active, outcome);
  }

  abandonTurn(agentId: string): Promise<void> {
    const active = this.activeByAgent.get(agentId);
    if (!active) return Promise.resolve();
    this.activeByAgent.delete(agentId);
    return this.abandonSnapshot(active);
  }

  async deleteAgent(agentId: string): Promise<void> {
    this.activeByAgent.delete(agentId);
    await this.store.deleteAgent(agentId);
  }

  listTurns(agentId: string): Promise<TurnDiffRecord[]> {
    return this.store.listForAgent(agentId);
  }

  async resolveTurn(agentId: string, turnRecordId?: string): Promise<ResolvedTurnDiff | null> {
    const record = turnRecordId
      ? await this.store.get(turnRecordId)
      : await this.store.latestForAgent(agentId);
    if (!record || record.agentId !== agentId) return null;
    if (!record.startTree) {
      return {
        kind: "unavailable",
        record,
        error: `Turn diff unavailable: ${record.captureFailureReason ?? "start capture failed"}`,
      };
    }
    if (record.completedAt === null) {
      return { kind: "active", record, startTree: record.startTree };
    }
    if (record.endTree) {
      return {
        kind: "terminal",
        record,
        startTree: record.startTree,
        endTree: record.endTree,
      };
    }
    return {
      kind: "unavailable",
      record,
      error: `Turn diff unavailable: ${record.captureFailureReason ?? "end capture missing"}`,
    };
  }

  subscribeTransitions(listener: (transition: TurnDiffTransition) => void): () => void {
    this.transitionListeners.add(listener);
    return () => this.transitionListeners.delete(listener);
  }

  private takeActive(agentId: string, providerTurnId: string): ActiveTurnDiff | null {
    const active = this.activeByAgent.get(agentId);
    if (!active || active.providerTurnId !== providerTurnId) return null;
    this.activeByAgent.delete(agentId);
    return active;
  }

  private async captureTerminalTree(
    active: ActiveTurnDiff,
    outcome: TurnDiffTerminalOutcome,
  ): Promise<void> {
    let endCapture: WorktreeCapture | null = null;
    try {
      const completedAt = this.now().toISOString();
      const record = await this.store.get(active.turnRecordId);
      if (record?.startTree === null) {
        await this.store.finishTurn({
          turnRecordId: active.turnRecordId,
          completedAt,
          outcome,
          endCapture: null,
        });
        return;
      }
      const capture = await this.capture({
        cwd: active.cwd,
        paseoHome: this.paseoHome,
        serverId: this.serverId,
        captureId: turnCaptureId(active.agentId, active.turnRecordId, "end"),
        purpose: "end",
        ...(this.captureTimeoutMs === undefined ? {} : { timeoutMs: this.captureTimeoutMs }),
      });
      if (capture.status === "captured") {
        endCapture = capture;
        await this.store.finishTurn({
          turnRecordId: active.turnRecordId,
          completedAt,
          outcome,
          endCapture,
        });
      } else {
        await this.store.finishTurn({
          turnRecordId: active.turnRecordId,
          completedAt,
          outcome,
          endCapture: null,
          captureFailureReason: capture.reason,
        });
        this.logger.warn(
          { agentId: active.agentId, reason: capture.reason, error: capture.error },
          "Turn diff end capture failed",
        );
      }
    } catch (error) {
      if (endCapture) {
        await releaseWorktreeCapture(endCapture).catch((cleanupError) => {
          this.logger.warn(
            { err: cleanupError, turnRecordId: active.turnRecordId },
            "Failed to release unrecorded end capture",
          );
        });
      }
      this.logger.warn(
        { err: error, agentId: active.agentId, turnRecordId: active.turnRecordId },
        "Failed to settle terminal turn diff",
      );
    } finally {
      this.notifyTransition({ agentId: active.agentId, cwd: active.cwd });
    }
  }

  private async abandonSnapshot(active: ActiveTurnDiff): Promise<void> {
    try {
      await this.store.abandonTurn({
        turnRecordId: active.turnRecordId,
        completedAt: this.now().toISOString(),
      });
    } catch (error) {
      this.logger.warn(
        { err: error, agentId: active.agentId, turnRecordId: active.turnRecordId },
        "Failed to abandon turn diff",
      );
    } finally {
      this.notifyTransition({ agentId: active.agentId, cwd: active.cwd });
    }
  }

  private notifyTransition(transition: TurnDiffTransition): void {
    this.checkoutDiffManager.scheduleRefreshForCwd(transition.cwd);
    for (const listener of this.transitionListeners) listener(transition);
  }
}

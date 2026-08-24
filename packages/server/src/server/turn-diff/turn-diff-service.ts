import { randomUUID } from "node:crypto";
import type pino from "pino";
import type { ParsedDiffFile } from "@getpaseo/protocol/messages";
import type { WorkspaceGitService } from "../workspace-git-service.js";
import {
  captureWorktree,
  getCaptureIndexPath,
  type WorktreeCapture,
  type WorktreeCapturePhase,
} from "./capture.js";
import { TurnDiffStore, type TurnDiffRecord } from "./turn-diff-store.js";

type TurnDiffWorkspace = Pick<WorkspaceGitService, "getCheckoutDiff">;

export interface TurnDiffRefreshTarget {
  scheduleRefreshForCwd(cwd: string): void;
}

export interface PreparedTurnDiff {
  agentId: string;
  turnRecordId: string;
}

export type ResolvedTurnDiff =
  | {
      kind: "active";
      record: TurnDiffRecord;
      capture: {
        treeOid: string;
        indexPath: string;
        worktreeRoot: string;
      };
    }
  | {
      kind: "frozen";
      record: TurnDiffRecord;
      files: ParsedDiffFile[];
      diffTooLarge: boolean;
    }
  | { kind: "unavailable"; record: TurnDiffRecord; error: string };

interface ActiveTurnDiff {
  agentId: string;
  cwd: string;
  turnRecordId: string;
  providerTurnId: string | null;
  capture: WorktreeCapture | null;
}

export interface TurnDiffServiceOptions {
  paseoHome: string;
  serverId: string;
  store: TurnDiffStore;
  checkoutDiffManager: TurnDiffRefreshTarget;
  workspaceGitService: TurnDiffWorkspace;
  logger: pino.Logger;
  idFactory?: () => string;
  now?: () => Date;
  captureTimeoutMs?: number;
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
  private readonly workspaceGitService: TurnDiffWorkspace;
  private readonly logger: pino.Logger;
  private readonly idFactory: () => string;
  private readonly now: () => Date;
  private readonly captureTimeoutMs: number | undefined;
  private readonly activeByAgent = new Map<string, ActiveTurnDiff>();
  private readonly transitionListeners = new Set<(transition: TurnDiffTransition) => void>();

  constructor(options: TurnDiffServiceOptions) {
    this.paseoHome = options.paseoHome;
    this.serverId = options.serverId;
    this.store = options.store;
    this.checkoutDiffManager = options.checkoutDiffManager;
    this.workspaceGitService = options.workspaceGitService;
    this.logger = options.logger.child({ module: "turn-diff-service" });
    this.idFactory = options.idFactory ?? randomUUID;
    this.now = options.now ?? (() => new Date());
    this.captureTimeoutMs = options.captureTimeoutMs;
  }

  async prepareTurn(agentId: string, cwd: string): Promise<PreparedTurnDiff | null> {
    const turnRecordId = this.idFactory();
    const startedAt = this.now().toISOString();
    let latestPhase: WorktreeCapturePhase | null = null;
    try {
      const capture = await captureWorktree({
        cwd,
        paseoHome: this.paseoHome,
        serverId: this.serverId,
        captureId: `turn-${turnRecordId}`,
        ...(this.captureTimeoutMs === undefined ? {} : { timeoutMs: this.captureTimeoutMs }),
        onPhase: async (phase) => {
          latestPhase = phase;
          await this.store.stageCapture({ turnRecordId, agentId, startedAt, phase });
        },
      });
      if (capture.status === "captured") {
        await this.store.commitCapturedTurn({ turnRecordId, agentId, startedAt, capture });
        this.activeByAgent.set(agentId, {
          agentId,
          cwd,
          turnRecordId,
          providerTurnId: null,
          capture,
        });
      } else {
        const identity = latestPhase ?? { worktreeRoot: cwd, gitCommonDir: cwd };
        await this.store.commitCaptureFailed({
          turnRecordId,
          agentId,
          startedAt,
          worktreeRoot: identity.worktreeRoot,
          gitCommonDir: identity.gitCommonDir,
          refMayExist: latestPhase !== null,
        });
        this.activeByAgent.set(agentId, {
          agentId,
          cwd,
          turnRecordId,
          providerTurnId: null,
          capture: null,
        });
        this.logger.warn({ agentId, error: capture.error }, "Turn diff capture failed open");
      }
      this.notifyTransition({ agentId, cwd });
      return { agentId, turnRecordId };
    } catch (error) {
      this.logger.warn({ err: error, agentId }, "Turn diff preparation failed open");
      await this.store.discard(turnRecordId).catch((cleanupError) => {
        this.logger.warn(
          { err: cleanupError, agentId, turnRecordId },
          "Failed to clean up turn diff preparation",
        );
      });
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
    if (outcome === "canceled") return this.abandonSnapshot(active);
    return this.freezeSnapshot(active, outcome);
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
    if (record.completedAt === null && record.startTree) {
      return {
        kind: "active",
        record,
        capture: {
          treeOid: record.startTree,
          indexPath: getCaptureIndexPath({ paseoHome: this.paseoHome, ...record }),
          worktreeRoot: record.worktreeRoot,
        },
      };
    }
    const files = await this.store.readFrozenDiff(record.turnRecordId);
    if (files) {
      return { kind: "frozen", record, files, diffTooLarge: record.diffTooLarge };
    }
    const error =
      record.outcome === "captureFailed"
        ? "Turn diff unavailable because the start capture failed"
        : "Turn diff is unavailable";
    return { kind: "unavailable", record, error };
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

  private async freezeSnapshot(
    active: ActiveTurnDiff,
    outcome: Exclude<TurnDiffTerminalOutcome, "canceled">,
  ): Promise<void> {
    try {
      if (!active.capture) {
        await this.store.finishWithoutDiff({
          turnRecordId: active.turnRecordId,
          completedAt: this.now().toISOString(),
          outcome: "captureFailed",
        });
        return;
      }
      const diff = await this.workspaceGitService.getCheckoutDiff(
        active.capture.worktreeRoot,
        {
          mode: "uncommitted",
          capture: active.capture,
          includeStructured: true,
        },
        { force: true, reason: "turn-diff-terminal" },
      );
      const files: ParsedDiffFile[] = [...(diff.structured ?? [])];
      files.sort((left, right) => left.path.localeCompare(right.path));
      await this.store.completeTurn({
        turnRecordId: active.turnRecordId,
        completedAt: this.now().toISOString(),
        outcome,
        files,
        diffTooLarge: diff.diffTooLarge === true,
      });
    } catch (error) {
      this.logger.warn(
        { err: error, agentId: active.agentId, turnRecordId: active.turnRecordId },
        "Failed to freeze terminal turn diff",
      );
      await this.store
        .finishWithoutDiff({
          turnRecordId: active.turnRecordId,
          completedAt: this.now().toISOString(),
          outcome,
        })
        .catch((storeError) => {
          this.logger.warn(
            { err: storeError, turnRecordId: active.turnRecordId },
            "Failed to settle unavailable terminal turn diff",
          );
        });
    } finally {
      this.notifyTransition({ agentId: active.agentId, cwd: active.cwd });
    }
  }

  private async abandonSnapshot(active: ActiveTurnDiff): Promise<void> {
    try {
      await this.store.finishWithoutDiff({
        turnRecordId: active.turnRecordId,
        completedAt: this.now().toISOString(),
        outcome: "abandoned",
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

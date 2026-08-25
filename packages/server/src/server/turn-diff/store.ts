import { readFile, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { runGitCommand } from "../../utils/run-git-command.js";
import { writeJsonFileAtomic } from "../atomic-file.js";
import {
  buildPaseoCaptureRefName,
  listCaptureIndexIdentities,
  type CaptureFailureReason,
  type WorktreeCapture,
} from "./capture.js";

export const TURN_DIFF_RETENTION_PER_AGENT = 20;
export const TURN_DIFF_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;

const TurnDiffRecordSchema = z.object({
  turnRecordId: z.string(),
  agentId: z.string(),
  turnId: z.string().nullable(),
  gitCommonDir: z.string(),
  worktreeRoot: z.string(),
  startedAt: z.string(),
  completedAt: z.string().nullable(),
  outcome: z.string(),
  startTree: z.string().nullable(),
  endTree: z.string().nullable(),
  captureFailureReason: z.string().nullable(),
});

export type TurnDiffRecord = z.infer<typeof TurnDiffRecordSchema>;

export interface TurnDiffStoreOptions {
  paseoHome: string;
  serverId: string;
  now?: () => Date;
}

interface CreateCapturedTurnInput {
  turnRecordId: string;
  agentId: string;
  startedAt: string;
  capture: WorktreeCapture;
}

interface CreateCaptureFailedInput {
  turnRecordId: string;
  agentId: string;
  startedAt: string;
  worktreeRoot: string;
  gitCommonDir: string;
  reason: CaptureFailureReason;
}

interface FinishTurnInput {
  turnRecordId: string;
  completedAt: string;
  outcome: string;
  endCapture: WorktreeCapture | null;
  captureFailureReason?: CaptureFailureReason;
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export function turnCaptureId(
  agentId: string,
  turnRecordId: string,
  edge: "start" | "end",
): string {
  return `turns/${agentId}/${turnRecordId}/${edge}`;
}

export class TurnDiffStore {
  private readonly paseoHome: string;
  private readonly recordsRoot: string;
  private readonly serverId: string;
  private readonly now: () => Date;
  private readonly records = new Map<string, TurnDiffRecord>();
  private mutationTail: Promise<void> = Promise.resolve();
  private initialized = false;

  constructor(options: TurnDiffStoreOptions) {
    this.paseoHome = options.paseoHome;
    this.recordsRoot = join(options.paseoHome, "turn-diffs", "records");
    this.serverId = options.serverId;
    this.now = options.now ?? (() => new Date());
  }

  async initialize(): Promise<void> {
    await this.serialize(async () => {
      this.records.clear();
      for (const filePath of await this.listJsonFiles(this.recordsRoot)) {
        const record = TurnDiffRecordSchema.parse(JSON.parse(await readFile(filePath, "utf8")));
        this.records.set(record.turnRecordId, record);
      }

      for (const record of this.records.values()) {
        let reconciled = record;
        if (reconciled.completedAt === null) {
          reconciled = {
            ...reconciled,
            completedAt: this.now().toISOString(),
            outcome: "abandoned",
          };
        }
        if (
          reconciled.startTree &&
          !(await this.refMatches(reconciled, "start", reconciled.startTree))
        ) {
          reconciled = {
            ...reconciled,
            outcome: "captureFailed",
            startTree: null,
            endTree: null,
            captureFailureReason: "missing_start_ref",
          };
        } else if (
          reconciled.endTree &&
          !(await this.refMatches(reconciled, "end", reconciled.endTree))
        ) {
          reconciled = {
            ...reconciled,
            outcome: "captureFailed",
            endTree: null,
            captureFailureReason: "missing_end_ref",
          };
        }
        if (reconciled !== record) await this.writeRecord(reconciled);
      }

      await this.pruneOrphanTurnRefs();
      await this.pruneRetention();
      this.initialized = true;
    });
  }

  async createCapturedTurn(input: CreateCapturedTurnInput): Promise<TurnDiffRecord> {
    this.assertInitialized();
    return this.serialize(async () => {
      const record: TurnDiffRecord = {
        turnRecordId: input.turnRecordId,
        agentId: input.agentId,
        turnId: null,
        gitCommonDir: input.capture.gitCommonDir,
        worktreeRoot: input.capture.worktreeRoot,
        startedAt: input.startedAt,
        completedAt: null,
        outcome: "open",
        startTree: input.capture.treeOid,
        endTree: null,
        captureFailureReason: null,
      };
      await this.writeRecord(record);
      return record;
    });
  }

  async createCaptureFailed(input: CreateCaptureFailedInput): Promise<TurnDiffRecord> {
    this.assertInitialized();
    return this.serialize(async () => {
      const record: TurnDiffRecord = {
        turnRecordId: input.turnRecordId,
        agentId: input.agentId,
        turnId: null,
        gitCommonDir: input.gitCommonDir,
        worktreeRoot: input.worktreeRoot,
        startedAt: input.startedAt,
        completedAt: null,
        outcome: "captureFailed",
        startTree: null,
        endTree: null,
        captureFailureReason: input.reason,
      };
      await this.writeRecord(record);
      return record;
    });
  }

  async bindProviderTurn(turnRecordId: string, turnId: string): Promise<TurnDiffRecord> {
    this.assertInitialized();
    return this.serialize(async () => {
      const record = { ...this.requireRecord(turnRecordId), turnId };
      await this.writeRecord(record);
      return record;
    });
  }

  async get(turnRecordId: string): Promise<TurnDiffRecord | null> {
    this.assertInitialized();
    return this.records.get(turnRecordId) ?? null;
  }

  async latestForAgent(agentId: string): Promise<TurnDiffRecord | null> {
    return (await this.listForAgent(agentId))[0] ?? null;
  }

  async finishTurn(input: FinishTurnInput): Promise<TurnDiffRecord> {
    this.assertInitialized();
    return this.serialize(async () => {
      const current = this.requireRecord(input.turnRecordId);
      if (
        input.endCapture &&
        (input.endCapture.gitCommonDir !== current.gitCommonDir ||
          input.endCapture.worktreeRoot !== current.worktreeRoot)
      ) {
        throw new Error(`End capture identity changed for turn ${input.turnRecordId}`);
      }
      const completed: TurnDiffRecord = {
        ...current,
        completedAt: input.completedAt,
        outcome: current.startTree ? input.outcome : "captureFailed",
        endTree: input.endCapture?.treeOid ?? null,
        captureFailureReason: current.captureFailureReason ?? input.captureFailureReason ?? null,
      };
      await this.writeRecord(completed);
      await this.pruneRetention();
      return completed;
    });
  }

  async abandonTurn(input: { turnRecordId: string; completedAt: string }): Promise<TurnDiffRecord> {
    this.assertInitialized();
    return this.serialize(async () => {
      const current = this.requireRecord(input.turnRecordId);
      const completed: TurnDiffRecord = {
        ...current,
        completedAt: input.completedAt,
        outcome: current.startTree ? "abandoned" : "captureFailed",
      };
      await this.writeRecord(completed);
      await this.pruneRetention();
      return completed;
    });
  }

  async discard(turnRecordId: string): Promise<void> {
    this.assertInitialized();
    await this.serialize(async () => {
      const record = this.records.get(turnRecordId);
      if (record) await this.deleteRecord(record);
    });
  }

  async deleteAgent(agentId: string): Promise<void> {
    this.assertInitialized();
    await this.serialize(async () => {
      const records = Array.from(this.records.values()).filter(
        (record) => record.agentId === agentId,
      );
      for (const record of records) await this.deleteRecord(record);
    });
  }

  async listForAgent(agentId: string): Promise<TurnDiffRecord[]> {
    this.assertInitialized();
    return Array.from(this.records.values())
      .filter((record) => record.agentId === agentId)
      .sort((left, right) => right.startedAt.localeCompare(left.startedAt));
  }

  private async refMatches(
    record: TurnDiffRecord,
    edge: "start" | "end",
    expectedOid: string,
  ): Promise<boolean> {
    if (!(await this.pathExists(record.gitCommonDir))) return false;
    const refName = this.refName(record, edge);
    const result = await runGitCommand(
      ["--git-dir", record.gitCommonDir, "show-ref", "--verify", "--hash", refName],
      { cwd: record.gitCommonDir, acceptExitCodes: [0, 1, 128] },
    );
    return result.exitCode === 0 && result.stdout.trim() === expectedOid;
  }

  private async pruneRetention(): Promise<void> {
    const expiredBefore = this.now().getTime() - TURN_DIFF_RETENTION_MS;
    const prunedIds = new Set<string>();
    const recordsByAgent = new Map<string, TurnDiffRecord[]>();
    for (const record of this.records.values()) {
      if (record.completedAt === null) continue;
      if (Date.parse(record.completedAt) < expiredBefore) {
        prunedIds.add(record.turnRecordId);
        continue;
      }
      const agentRecords = recordsByAgent.get(record.agentId) ?? [];
      agentRecords.push(record);
      recordsByAgent.set(record.agentId, agentRecords);
    }
    for (const agentRecords of recordsByAgent.values()) {
      agentRecords.sort((left, right) => right.startedAt.localeCompare(left.startedAt));
      for (const record of agentRecords.slice(TURN_DIFF_RETENTION_PER_AGENT)) {
        prunedIds.add(record.turnRecordId);
      }
    }
    for (const turnRecordId of prunedIds) {
      await this.deleteRecord(this.requireRecord(turnRecordId));
    }
  }

  private async pruneOrphanTurnRefs(): Promise<void> {
    const expectedRefsByGitCommonDir = new Map<string, Set<string>>();
    const gitCommonDirs = new Set<string>();
    for (const record of this.records.values()) {
      if (!record.startTree && !record.endTree) continue;
      gitCommonDirs.add(record.gitCommonDir);
      const expectedRefs = expectedRefsByGitCommonDir.get(record.gitCommonDir) ?? new Set<string>();
      if (record.startTree) expectedRefs.add(this.refName(record, "start"));
      if (record.endTree) expectedRefs.add(this.refName(record, "end"));
      expectedRefsByGitCommonDir.set(record.gitCommonDir, expectedRefs);
    }
    for (const identity of await listCaptureIndexIdentities(this.paseoHome)) {
      gitCommonDirs.add(identity.gitCommonDir);
    }

    const namespace = `refs/paseo/${this.serverId}/turns`;
    for (const gitCommonDir of gitCommonDirs) {
      if (!(await this.pathExists(gitCommonDir))) continue;
      const expectedRefs = expectedRefsByGitCommonDir.get(gitCommonDir) ?? new Set<string>();
      const listed = await runGitCommand(
        ["--git-dir", gitCommonDir, "for-each-ref", "--format=%(refname)", namespace],
        { cwd: gitCommonDir },
      );
      for (const refName of listed.stdout.split("\n").filter(Boolean)) {
        if (!expectedRefs.has(refName)) await this.deleteRef(gitCommonDir, refName);
      }
    }
  }

  private async deleteRecord(record: TurnDiffRecord): Promise<void> {
    await rm(this.recordPath(record), { force: true });
    this.records.delete(record.turnRecordId);
    if (!(await this.pathExists(record.gitCommonDir))) return;
    if (record.startTree) await this.deleteRef(record.gitCommonDir, this.refName(record, "start"));
    if (record.endTree) await this.deleteRef(record.gitCommonDir, this.refName(record, "end"));
  }

  private async deleteRef(gitCommonDir: string, refName: string): Promise<void> {
    await runGitCommand(["--git-dir", gitCommonDir, "update-ref", "-d", refName], {
      cwd: gitCommonDir,
    });
  }

  private async pathExists(path: string): Promise<boolean> {
    try {
      await stat(path);
      return true;
    } catch (error) {
      if (isMissingFile(error)) return false;
      throw error;
    }
  }

  private async writeRecord(record: TurnDiffRecord): Promise<void> {
    const parsed = TurnDiffRecordSchema.parse(record);
    await writeJsonFileAtomic(this.recordPath(parsed), parsed);
    this.records.set(parsed.turnRecordId, parsed);
  }

  private requireRecord(turnRecordId: string): TurnDiffRecord {
    const record = this.records.get(turnRecordId);
    if (!record) throw new Error(`Turn diff record ${turnRecordId} not found`);
    return record;
  }

  private recordPath(record: Pick<TurnDiffRecord, "agentId" | "turnRecordId">): string {
    return join(this.recordsRoot, record.agentId, `${record.turnRecordId}.json`);
  }

  private refName(
    record: Pick<TurnDiffRecord, "agentId" | "turnRecordId">,
    edge: "start" | "end",
  ): string {
    return buildPaseoCaptureRefName(
      this.serverId,
      turnCaptureId(record.agentId, record.turnRecordId, edge),
    );
  }

  private async listJsonFiles(root: string): Promise<string[]> {
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true, recursive: true });
    } catch (error) {
      if (isMissingFile(error)) return [];
      throw error;
    }
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => join(entry.parentPath, entry.name))
      .sort();
  }

  private assertInitialized(): void {
    if (!this.initialized) throw new Error("TurnDiffStore must be initialized before use");
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationTail.then(operation);
    this.mutationTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

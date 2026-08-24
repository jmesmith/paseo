import { readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { ParsedDiffFileSchema, type ParsedDiffFile } from "@getpaseo/protocol/messages";
import { z } from "zod";
import { runGitCommand } from "../../utils/run-git-command.js";
import { writeJsonFileAtomic } from "../atomic-file.js";
import {
  releaseWorktreeCapture,
  type WorktreeCapture,
  type WorktreeCapturePhase,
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
  resultPath: z.string().nullable(),
  diffTooLarge: z.boolean(),
});

export type TurnDiffRecord = z.infer<typeof TurnDiffRecordSchema>;

const TurnDiffJournalSchema = z.object({
  phase: z.enum([
    "capture_started",
    "capture_prepared",
    "finalize_prepared",
    "diff_persisted",
    "record_finalized",
    "delete_prepared",
  ]),
  refName: z.string(),
  treeOid: z.string().nullable(),
  record: TurnDiffRecordSchema,
});

type TurnDiffJournal = z.infer<typeof TurnDiffJournalSchema>;

export interface TurnDiffStoreOptions {
  paseoHome: string;
  serverId: string;
  now?: () => Date;
}

interface StageCaptureInput {
  turnRecordId: string;
  agentId: string;
  startedAt: string;
  phase: WorktreeCapturePhase;
}

interface CommitCapturedTurnInput {
  turnRecordId: string;
  agentId: string;
  startedAt: string;
  capture: WorktreeCapture;
}

interface CompleteTurnInput {
  turnRecordId: string;
  completedAt: string;
  outcome: string;
  files: ParsedDiffFile[];
  diffTooLarge: boolean;
}

interface CaptureFailedInput {
  turnRecordId: string;
  agentId: string;
  startedAt: string;
  worktreeRoot: string;
  gitCommonDir: string;
  refMayExist: boolean;
}

const FrozenDiffSchema = z.array(ParsedDiffFileSchema);

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export class TurnDiffStore {
  private readonly root: string;
  private readonly recordsRoot: string;
  private readonly journalsRoot: string;
  private readonly serverId: string;
  private readonly now: () => Date;
  private readonly records = new Map<string, TurnDiffRecord>();
  private mutationTail: Promise<void> = Promise.resolve();
  private initialized = false;

  constructor(options: TurnDiffStoreOptions) {
    this.root = join(options.paseoHome, "turn-diffs");
    this.recordsRoot = join(this.root, "records");
    this.journalsRoot = join(this.root, "journal");
    this.serverId = options.serverId;
    this.now = options.now ?? (() => new Date());
  }

  async initialize(): Promise<void> {
    await this.serialize(async () => {
      this.records.clear();
      const gitCommonDirs = new Set<string>();
      for (const filePath of await this.listJsonFiles(this.recordsRoot)) {
        const record = TurnDiffRecordSchema.parse(JSON.parse(await readFile(filePath, "utf8")));
        this.records.set(record.turnRecordId, record);
        if (record.startTree) gitCommonDirs.add(record.gitCommonDir);
      }
      for (const filePath of await this.listJsonFiles(this.journalsRoot)) {
        const journal = TurnDiffJournalSchema.parse(JSON.parse(await readFile(filePath, "utf8")));
        if (journal.treeOid) gitCommonDirs.add(journal.record.gitCommonDir);
        await this.recoverJournal(journal);
        await rm(filePath, { force: true });
      }
      for (const record of this.records.values()) {
        if (record.completedAt === null) {
          await this.writeRecord({
            ...record,
            completedAt: this.now().toISOString(),
            outcome: "abandoned",
            resultPath: null,
            diffTooLarge: false,
          });
        }
        if (record.startTree) await this.releaseTurnRef(record);
      }
      await this.pruneOrphanTurnRefs(gitCommonDirs);
      await this.pruneRetention();
      this.initialized = true;
    });
  }

  async stageCapture(input: StageCaptureInput): Promise<void> {
    this.assertInitialized();
    await this.serialize(async () => {
      const record: TurnDiffRecord = {
        turnRecordId: input.turnRecordId,
        agentId: input.agentId,
        turnId: null,
        gitCommonDir: input.phase.gitCommonDir,
        worktreeRoot: input.phase.worktreeRoot,
        startedAt: input.startedAt,
        completedAt: null,
        outcome: "open",
        startTree: input.phase.treeOid,
        resultPath: null,
        diffTooLarge: false,
      };
      const journal: TurnDiffJournal = {
        phase: input.phase.phase === "identity_resolved" ? "capture_started" : "capture_prepared",
        refName: input.phase.refName,
        treeOid: input.phase.treeOid,
        record,
      };
      await writeJsonFileAtomic(this.journalPath(input.turnRecordId), journal);
    });
  }

  async commitCapturedTurn(input: CommitCapturedTurnInput): Promise<TurnDiffRecord> {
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
        resultPath: null,
        diffTooLarge: false,
      };
      await this.writeRecord(record);
      await rm(this.journalPath(record.turnRecordId), { force: true });
      return record;
    });
  }

  async commitCaptureFailed(input: CaptureFailedInput): Promise<TurnDiffRecord> {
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
        resultPath: null,
        diffTooLarge: false,
      };
      if (input.refMayExist) await this.releaseTurnRef(record);
      await this.writeRecord(record);
      await rm(this.journalPath(record.turnRecordId), { force: true });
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

  async finishWithoutDiff(input: {
    turnRecordId: string;
    completedAt: string;
    outcome: string;
  }): Promise<TurnDiffRecord> {
    this.assertInitialized();
    return this.serialize(async () => {
      const current = this.requireRecord(input.turnRecordId);
      const completed: TurnDiffRecord = {
        ...current,
        completedAt: input.completedAt,
        outcome: input.outcome,
        resultPath: null,
        diffTooLarge: false,
      };
      await this.writeJournal({
        phase: "record_finalized",
        refName: this.refName(completed.turnRecordId),
        treeOid: completed.startTree,
        record: completed,
      });
      await this.writeRecord(completed);
      if (completed.startTree) await this.releaseTurnRef(completed);
      await rm(this.journalPath(completed.turnRecordId), { force: true });
      await rm(this.frozenDiffPath(completed), { force: true });
      await this.pruneRetention();
      return completed;
    });
  }

  async discard(turnRecordId: string): Promise<void> {
    this.assertInitialized();
    await this.serialize(async () => {
      const record = this.records.get(turnRecordId);
      if (record) {
        await this.deleteRecord(record);
        return;
      }
      const journal = await this.readJournal(turnRecordId);
      if (journal?.treeOid) await this.releaseTurnRef(journal.record);
      if (journal) await rm(this.frozenDiffPath(journal.record), { force: true });
      await rm(this.journalPath(turnRecordId), { force: true });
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

  async completeTurn(input: CompleteTurnInput): Promise<TurnDiffRecord> {
    this.assertInitialized();
    return this.serialize(async () => {
      const current = this.requireRecord(input.turnRecordId);
      const files = FrozenDiffSchema.parse(input.files);
      const resultPath = join("results", current.agentId, `${current.turnRecordId}.json`);
      await this.writeJournal({
        phase: "finalize_prepared",
        refName: this.refName(current.turnRecordId),
        treeOid: current.startTree,
        record: current,
      });
      await writeJsonFileAtomic(join(this.root, resultPath), files);
      await this.writeJournal({
        phase: "diff_persisted",
        refName: this.refName(current.turnRecordId),
        treeOid: current.startTree,
        record: current,
      });
      const completed: TurnDiffRecord = {
        ...current,
        completedAt: input.completedAt,
        outcome: input.outcome,
        resultPath,
        diffTooLarge: input.diffTooLarge,
      };
      await this.writeJournal({
        phase: "record_finalized",
        refName: this.refName(current.turnRecordId),
        treeOid: current.startTree,
        record: completed,
      });
      await this.writeRecord(completed);
      await this.releaseTurnRef(completed);
      await rm(this.journalPath(current.turnRecordId), { force: true });
      await this.pruneRetention();
      return completed;
    });
  }

  async readFrozenDiff(turnRecordId: string): Promise<ParsedDiffFile[] | null> {
    this.assertInitialized();
    const record = this.records.get(turnRecordId);
    if (!record?.resultPath) return null;
    const content = await readFile(this.frozenDiffPath(record), "utf8");
    return FrozenDiffSchema.parse(JSON.parse(content));
  }

  private async recoverJournal(journal: TurnDiffJournal): Promise<void> {
    if (journal.phase === "delete_prepared") {
      if (journal.treeOid) await this.releaseTurnRef(journal.record);
      await rm(this.recordPath(journal.record), { force: true });
      await rm(this.frozenDiffPath(journal.record), { force: true });
      this.records.delete(journal.record.turnRecordId);
      return;
    }
    const record = this.records.get(journal.record.turnRecordId);
    if (journal.phase === "record_finalized" && record && record.completedAt !== null) {
      if (journal.treeOid) await this.releaseTurnRef(record);
      return;
    }
    await rm(this.frozenDiffPath(journal.record), { force: true });
    if (record) {
      await this.writeRecord({
        ...record,
        completedAt: this.now().toISOString(),
        outcome: "abandoned",
        resultPath: null,
        diffTooLarge: false,
      });
    }
    if (journal.treeOid) await this.releaseTurnRef(journal.record);
  }

  private async releaseTurnRef(record: TurnDiffRecord): Promise<void> {
    await releaseWorktreeCapture({
      refName: this.refName(record.turnRecordId),
      worktreeRoot: record.worktreeRoot,
      gitCommonDir: record.gitCommonDir,
    }).catch((error) => {
      if (!isMissingFile(error)) throw error;
    });
  }

  private async pruneRetention(): Promise<void> {
    const expiredBefore = this.now().getTime() - TURN_DIFF_RETENTION_MS;
    const prunedIds = new Set<string>();
    const recordsByAgent = new Map<string, TurnDiffRecord[]>();
    for (const record of this.records.values()) {
      if (record.completedAt === null) continue;
      const retentionTimestamp = Date.parse(record.completedAt);
      if (retentionTimestamp < expiredBefore) {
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

  private async pruneOrphanTurnRefs(gitCommonDirs: ReadonlySet<string>): Promise<void> {
    const prefix = `refs/paseo/${this.serverId}/captures/turn-`;
    const namespace = `refs/paseo/${this.serverId}/captures`;
    for (const gitCommonDir of gitCommonDirs) {
      let listed;
      try {
        listed = await runGitCommand(
          ["--git-dir", gitCommonDir, "for-each-ref", "--format=%(refname)", namespace],
          { cwd: gitCommonDir },
        );
      } catch (error) {
        if (isMissingFile(error)) continue;
        throw error;
      }
      const refs = listed.stdout.split("\n").filter((ref) => ref.startsWith(prefix));
      for (const refName of refs) {
        await runGitCommand(["--git-dir", gitCommonDir, "update-ref", "-d", refName], {
          cwd: gitCommonDir,
        });
      }
    }
  }

  private async deleteRecord(record: TurnDiffRecord): Promise<void> {
    await this.writeJournal({
      phase: "delete_prepared",
      refName: this.refName(record.turnRecordId),
      treeOid: record.startTree,
      record,
    });
    if (record.startTree) await this.releaseTurnRef(record);
    await rm(this.recordPath(record), { force: true });
    await rm(this.frozenDiffPath(record), { force: true });
    this.records.delete(record.turnRecordId);
    await rm(this.journalPath(record.turnRecordId), { force: true });
  }

  private async writeRecord(record: TurnDiffRecord): Promise<void> {
    const parsed = TurnDiffRecordSchema.parse(record);
    await writeJsonFileAtomic(this.recordPath(parsed), parsed);
    this.records.set(parsed.turnRecordId, parsed);
  }

  private async writeJournal(journal: TurnDiffJournal): Promise<void> {
    const parsed = TurnDiffJournalSchema.parse(journal);
    await writeJsonFileAtomic(this.journalPath(parsed.record.turnRecordId), parsed);
  }

  private async readJournal(turnRecordId: string): Promise<TurnDiffJournal | null> {
    try {
      return TurnDiffJournalSchema.parse(
        JSON.parse(await readFile(this.journalPath(turnRecordId), "utf8")),
      );
    } catch (error) {
      if (isMissingFile(error)) return null;
      throw error;
    }
  }

  private requireRecord(turnRecordId: string): TurnDiffRecord {
    const record = this.records.get(turnRecordId);
    if (!record) throw new Error(`Turn diff record ${turnRecordId} not found`);
    return record;
  }

  private recordPath(record: Pick<TurnDiffRecord, "agentId" | "turnRecordId">): string {
    return join(this.recordsRoot, record.agentId, `${record.turnRecordId}.json`);
  }

  private frozenDiffPath(record: Pick<TurnDiffRecord, "agentId" | "turnRecordId">): string {
    return join(this.root, "results", record.agentId, `${record.turnRecordId}.json`);
  }

  private journalPath(turnRecordId: string): string {
    return join(this.journalsRoot, `${turnRecordId}.json`);
  }

  private refName(turnRecordId: string): string {
    return `refs/paseo/${this.serverId}/captures/turn-${turnRecordId}`;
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

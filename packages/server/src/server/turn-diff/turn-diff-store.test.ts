import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { captureWorktree } from "./capture.js";
import { TurnDiffStore } from "./turn-diff-store.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("TurnDiffStore", () => {
  let root: string;
  let repo: string;
  let paseoHome: string;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "turn-diff-store-")));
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

  test("marks an in-flight turn abandoned on restart and releases its ref", async () => {
    const store = new TurnDiffStore({ paseoHome, serverId: "srv_test" });
    await store.initialize();
    const turnRecordId = "turn-record-1";
    const startedAt = "2026-08-24T12:00:00.000Z";
    const capture = await captureWorktree({
      cwd: repo,
      paseoHome,
      serverId: "srv_test",
      captureId: `turn-${turnRecordId}`,
      onPhase: (phase) =>
        store.stageCapture({
          turnRecordId,
          agentId: "agent-1",
          startedAt,
          phase,
        }),
    });
    expect(capture.status).toBe("captured");
    if (capture.status !== "captured") throw new Error(capture.error);
    await store.commitCapturedTurn({
      turnRecordId,
      agentId: "agent-1",
      startedAt,
      capture,
    });

    const restarted = new TurnDiffStore({
      paseoHome,
      serverId: "srv_test",
      now: () => new Date("2026-08-24T12:05:00.000Z"),
    });
    await restarted.initialize();

    expect(await restarted.listForAgent("agent-1")).toEqual([
      {
        turnRecordId,
        agentId: "agent-1",
        turnId: null,
        gitCommonDir: capture.gitCommonDir,
        worktreeRoot: capture.worktreeRoot,
        startedAt,
        completedAt: "2026-08-24T12:05:00.000Z",
        outcome: "abandoned",
        startTree: capture.treeOid,
        resultPath: null,
        diffTooLarge: false,
      },
    ]);
    expect(git(repo, ["for-each-ref", "--format=%(refname)", capture.refName])).toBe("");
  });

  test("releases an abandoned turn ref after its linked worktree is removed", async () => {
    const worktree = join(root, "linked-worktree");
    git(repo, ["worktree", "add", "-b", "linked", worktree]);
    const store = new TurnDiffStore({ paseoHome, serverId: "srv_test" });
    await store.initialize();
    const turnRecordId = "removed-worktree";
    const capture = await captureWorktree({
      cwd: worktree,
      paseoHome,
      serverId: "srv_test",
      captureId: `turn-${turnRecordId}`,
      onPhase: (phase) =>
        store.stageCapture({
          turnRecordId,
          agentId: "agent-1",
          startedAt: "2026-08-24T12:00:00.000Z",
          phase,
        }),
    });
    expect(capture.status).toBe("captured");
    if (capture.status !== "captured") throw new Error(capture.error);
    await store.commitCapturedTurn({
      turnRecordId,
      agentId: "agent-1",
      startedAt: "2026-08-24T12:00:00.000Z",
      capture,
    });
    git(repo, ["worktree", "remove", "--force", worktree]);

    const restarted = new TurnDiffStore({ paseoHome, serverId: "srv_test" });
    await restarted.initialize();

    expect(await restarted.listForAgent("agent-1")).toMatchObject([
      { turnRecordId, outcome: "abandoned" },
    ]);
    expect(git(repo, ["for-each-ref", "--format=%(refname)", capture.refName])).toBe("");
  });

  test("persists a frozen terminal diff and releases its start ref", async () => {
    const store = new TurnDiffStore({ paseoHome, serverId: "srv_test" });
    await store.initialize();
    const turnRecordId = "turn-record-frozen";
    const capture = await captureWorktree({
      cwd: repo,
      paseoHome,
      serverId: "srv_test",
      captureId: `turn-${turnRecordId}`,
      onPhase: (phase) =>
        store.stageCapture({
          turnRecordId,
          agentId: "agent-1",
          startedAt: "2026-08-24T12:00:00.000Z",
          phase,
        }),
    });
    expect(capture.status).toBe("captured");
    if (capture.status !== "captured") throw new Error(capture.error);
    await store.commitCapturedTurn({
      turnRecordId,
      agentId: "agent-1",
      startedAt: "2026-08-24T12:00:00.000Z",
      capture,
    });
    const files = [
      {
        path: "tracked.txt",
        isNew: false,
        isDeleted: false,
        additions: 1,
        deletions: 1,
        hunks: [
          {
            oldStart: 1,
            oldCount: 1,
            newStart: 1,
            newCount: 1,
            lines: [
              { type: "remove" as const, content: "initial" },
              { type: "add" as const, content: "changed" },
            ],
          },
        ],
      },
    ];

    await store.completeTurn({
      turnRecordId,
      completedAt: "2026-08-24T12:01:00.000Z",
      outcome: "completed",
      files,
      diffTooLarge: false,
    });

    const restarted = new TurnDiffStore({ paseoHome, serverId: "srv_test" });
    await restarted.initialize();
    const [record] = await restarted.listForAgent("agent-1");
    expect(record).toMatchObject({
      turnRecordId,
      completedAt: "2026-08-24T12:01:00.000Z",
      outcome: "completed",
      diffTooLarge: false,
    });
    expect(record?.resultPath).toBe(`results/agent-1/${turnRecordId}.json`);
    expect(await restarted.readFrozenDiff(turnRecordId)).toEqual(files);
    expect(git(repo, ["for-each-ref", "--format=%(refname)", capture.refName])).toBe("");
  });

  test.each([
    { phase: "capture_started", hasRecord: false, hasDiff: false, terminal: false },
    { phase: "capture_prepared", hasRecord: false, hasDiff: false, terminal: false },
    { phase: "finalize_prepared", hasRecord: true, hasDiff: false, terminal: false },
    { phase: "diff_persisted", hasRecord: true, hasDiff: true, terminal: false },
    { phase: "record_finalized", hasRecord: true, hasDiff: true, terminal: true },
    {
      phase: "delete_prepared",
      hasRecord: true,
      hasDiff: true,
      terminal: true,
      deleted: true,
    },
  ])("recovers an interrupted $phase journal", async (interruption) => {
    const turnRecordId = `interrupted-${interruption.phase}`;
    const gitCommonDir = git(repo, ["rev-parse", "--absolute-git-dir"]);
    const treeOid = git(repo, ["rev-parse", "HEAD^{tree}"]);
    const refName = `refs/paseo/srv_test/captures/turn-${turnRecordId}`;
    if (interruption.phase !== "capture_started") {
      git(repo, ["update-ref", refName, treeOid]);
    }
    const resultPath = `results/agent-1/${turnRecordId}.json`;
    const record = {
      turnRecordId,
      agentId: "agent-1",
      turnId: "provider-turn-1",
      gitCommonDir,
      worktreeRoot: repo,
      startedAt: "2026-08-24T12:00:00.000Z",
      completedAt: interruption.terminal ? "2026-08-24T12:01:00.000Z" : null,
      outcome: interruption.terminal ? "completed" : "open",
      startTree: interruption.phase === "capture_started" ? null : treeOid,
      resultPath: interruption.terminal ? resultPath : null,
      diffTooLarge: false,
    };
    if (interruption.hasRecord) {
      const recordDirectory = join(paseoHome, "turn-diffs", "records", "agent-1");
      mkdirSync(recordDirectory, { recursive: true });
      writeFileSync(join(recordDirectory, `${turnRecordId}.json`), JSON.stringify(record));
    }
    const frozenPath = join(paseoHome, "turn-diffs", resultPath);
    if (interruption.hasDiff) {
      mkdirSync(join(paseoHome, "turn-diffs", "results", "agent-1"), { recursive: true });
      writeFileSync(frozenPath, "[]");
    }
    const journalDirectory = join(paseoHome, "turn-diffs", "journal");
    mkdirSync(journalDirectory, { recursive: true });
    writeFileSync(
      join(journalDirectory, `${turnRecordId}.json`),
      JSON.stringify({ phase: interruption.phase, refName, treeOid: record.startTree, record }),
    );

    const restarted = new TurnDiffStore({
      paseoHome,
      serverId: "srv_test",
      now: () => new Date("2026-08-24T12:05:00.000Z"),
    });
    await restarted.initialize();

    const records = await restarted.listForAgent("agent-1");
    const expectedRecords =
      interruption.hasRecord && !interruption.deleted
        ? [
            {
              ...record,
              completedAt: interruption.terminal
                ? "2026-08-24T12:01:00.000Z"
                : "2026-08-24T12:05:00.000Z",
              outcome: interruption.terminal ? "completed" : "abandoned",
            },
          ]
        : [];
    expect(records).toEqual(expectedRecords);
    expect(existsSync(frozenPath)).toBe(interruption.terminal && !interruption.deleted);
    expect(git(repo, ["for-each-ref", "--format=%(refname)", refName])).toBe("");
    expect(existsSync(join(journalDirectory, `${turnRecordId}.json`))).toBe(false);
  });

  test("prunes records, frozen results, and refs after 20 turns or 30 days", async () => {
    const gitCommonDir = git(repo, ["rev-parse", "--absolute-git-dir"]);
    const treeOid = git(repo, ["rev-parse", "HEAD^{tree}"]);
    const recordsDirectory = join(paseoHome, "turn-diffs", "records", "agent-1");
    const resultsDirectory = join(paseoHome, "turn-diffs", "results", "agent-1");
    mkdirSync(recordsDirectory, { recursive: true });
    mkdirSync(resultsDirectory, { recursive: true });
    for (let index = 0; index < 22; index += 1) {
      const turnRecordId = `retained-${String(index).padStart(2, "0")}`;
      const startedAt = new Date(Date.UTC(2026, 7, index + 1, 12)).toISOString();
      const resultPath = `results/agent-1/${turnRecordId}.json`;
      writeFileSync(
        join(recordsDirectory, `${turnRecordId}.json`),
        JSON.stringify({
          turnRecordId,
          agentId: "agent-1",
          turnId: `provider-${index}`,
          gitCommonDir,
          worktreeRoot: repo,
          startedAt,
          completedAt: startedAt,
          outcome: "completed",
          startTree: treeOid,
          resultPath,
          diffTooLarge: false,
        }),
      );
      writeFileSync(join(resultsDirectory, `${turnRecordId}.json`), "[]");
      git(repo, ["update-ref", `refs/paseo/srv_test/captures/turn-${turnRecordId}`, treeOid]);
    }
    const expiredTurnRecordId = "expired-turn";
    const expiredRecordsDirectory = join(paseoHome, "turn-diffs", "records", "agent-2");
    const expiredResultsDirectory = join(paseoHome, "turn-diffs", "results", "agent-2");
    mkdirSync(expiredRecordsDirectory, { recursive: true });
    mkdirSync(expiredResultsDirectory, { recursive: true });
    writeFileSync(
      join(expiredRecordsDirectory, `${expiredTurnRecordId}.json`),
      JSON.stringify({
        turnRecordId: expiredTurnRecordId,
        agentId: "agent-2",
        turnId: "provider-expired",
        gitCommonDir,
        worktreeRoot: repo,
        startedAt: "2026-06-01T12:00:00.000Z",
        completedAt: "2026-06-01T12:01:00.000Z",
        outcome: "completed",
        startTree: treeOid,
        resultPath: `results/agent-2/${expiredTurnRecordId}.json`,
        diffTooLarge: false,
      }),
    );
    writeFileSync(join(expiredResultsDirectory, `${expiredTurnRecordId}.json`), "[]");
    git(repo, ["update-ref", `refs/paseo/srv_test/captures/turn-${expiredTurnRecordId}`, treeOid]);

    const store = new TurnDiffStore({
      paseoHome,
      serverId: "srv_test",
      now: () => new Date("2026-08-24T12:00:00.000Z"),
    });
    await store.initialize();

    expect((await store.listForAgent("agent-1")).map((record) => record.turnRecordId)).toEqual(
      Array.from({ length: 20 }, (_, offset) => `retained-${String(21 - offset).padStart(2, "0")}`),
    );
    expect(await store.listForAgent("agent-2")).toEqual([]);
    expect(existsSync(join(recordsDirectory, "retained-00.json"))).toBe(false);
    expect(existsSync(join(resultsDirectory, "retained-00.json"))).toBe(false);
    expect(existsSync(join(expiredRecordsDirectory, `${expiredTurnRecordId}.json`))).toBe(false);
    expect(existsSync(join(expiredResultsDirectory, `${expiredTurnRecordId}.json`))).toBe(false);
    expect(git(repo, ["for-each-ref", "--format=%(refname)", "refs/paseo/srv_test"])).toBe("");
  });

  test("prunes orphan turn refs only inside this server namespace", async () => {
    const gitCommonDir = git(repo, ["rev-parse", "--absolute-git-dir"]);
    const treeOid = git(repo, ["rev-parse", "HEAD^{tree}"]);
    const recordDirectory = join(paseoHome, "turn-diffs", "records", "agent-1");
    mkdirSync(recordDirectory, { recursive: true });
    writeFileSync(
      join(recordDirectory, "known.json"),
      JSON.stringify({
        turnRecordId: "known",
        agentId: "agent-1",
        turnId: "provider-known",
        gitCommonDir,
        worktreeRoot: repo,
        startedAt: "2026-08-24T12:00:00.000Z",
        completedAt: "2026-08-24T12:01:00.000Z",
        outcome: "completed",
        startTree: treeOid,
        resultPath: null,
        diffTooLarge: false,
      }),
    );
    const refs = [
      "refs/paseo/srv_test/captures/turn-known",
      "refs/paseo/srv_test/captures/turn-orphan",
      "refs/paseo/srv_test/captures/checkpoint-manual",
      "refs/paseo/srv_other/captures/turn-other-server",
    ];
    for (const ref of refs) git(repo, ["update-ref", ref, treeOid]);

    const store = new TurnDiffStore({ paseoHome, serverId: "srv_test" });
    await store.initialize();

    expect(
      git(repo, ["for-each-ref", "--format=%(refname)", "refs/paseo"]).split("\n").filter(Boolean),
    ).toEqual([
      "refs/paseo/srv_other/captures/turn-other-server",
      "refs/paseo/srv_test/captures/checkpoint-manual",
    ]);
  });
});

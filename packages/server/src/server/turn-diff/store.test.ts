import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { captureWorktree, pruneOrphanedPaseoCaptureRefs, type WorktreeCapture } from "./capture.js";
import { TurnDiffStore, turnCaptureId, type TurnDiffRecord } from "./store.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function requireCapture(capture: Awaited<ReturnType<typeof captureWorktree>>): WorktreeCapture {
  expect(capture.status).toBe("captured");
  if (capture.status !== "captured") throw new Error(capture.error);
  return capture;
}

describe("TurnDiffStore", () => {
  let root: string;
  let repo: string;
  let paseoHome: string;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "turn-diff-records-")));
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

  test("keeps start and end refs pinned across restart", async () => {
    const store = new TurnDiffStore({ paseoHome, serverId: "srv_test" });
    await store.initialize();
    const turnRecordId = "terminal-turn";
    const start = requireCapture(
      await captureWorktree({
        cwd: repo,
        paseoHome,
        serverId: "srv_test",
        captureId: turnCaptureId("agent-1", turnRecordId, "start"),
      }),
    );
    await store.createCapturedTurn({
      turnRecordId,
      agentId: "agent-1",
      startedAt: "2026-08-24T12:00:00.000Z",
      capture: start,
    });
    writeFileSync(join(repo, "tracked.txt"), "changed\n");
    writeFileSync(join(repo, "untracked.txt"), "new\n");
    const end = requireCapture(
      await captureWorktree({
        cwd: repo,
        paseoHome,
        serverId: "srv_test",
        captureId: turnCaptureId("agent-1", turnRecordId, "end"),
        purpose: "end",
      }),
    );
    await store.finishTurn({
      turnRecordId,
      completedAt: "2026-08-24T12:01:00.000Z",
      outcome: "completed",
      endCapture: end,
    });

    const restarted = new TurnDiffStore({ paseoHome, serverId: "srv_test" });
    await restarted.initialize();
    await pruneOrphanedPaseoCaptureRefs({
      paseoHome,
      serverId: "srv_test",
      referencedRefs: restarted.listCaptureRefs(),
    });

    expect(await restarted.listForAgent("agent-1")).toEqual([
      {
        turnRecordId,
        agentId: "agent-1",
        turnId: null,
        gitCommonDir: start.gitCommonDir,
        worktreeRoot: start.worktreeRoot,
        startedAt: "2026-08-24T12:00:00.000Z",
        completedAt: "2026-08-24T12:01:00.000Z",
        outcome: "completed",
        startTree: start.treeOid,
        endTree: end.treeOid,
        captureFailureReason: null,
      },
    ]);
    expect(git(repo, ["rev-parse", start.refName])).toBe(start.treeOid);
    expect(git(repo, ["rev-parse", end.refName])).toBe(end.treeOid);
    expect(existsSync(join(paseoHome, "turn-diffs", "results"))).toBe(false);
    expect(existsSync(join(paseoHome, "turn-diffs", "journal"))).toBe(false);
  });

  test("marks an open turn abandoned on restart without releasing its start ref", async () => {
    const store = new TurnDiffStore({ paseoHome, serverId: "srv_test" });
    await store.initialize();
    const turnRecordId = "open-turn";
    const start = requireCapture(
      await captureWorktree({
        cwd: repo,
        paseoHome,
        serverId: "srv_test",
        captureId: turnCaptureId("agent-1", turnRecordId, "start"),
      }),
    );
    await store.createCapturedTurn({
      turnRecordId,
      agentId: "agent-1",
      startedAt: "2026-08-24T12:00:00.000Z",
      capture: start,
    });

    const restarted = new TurnDiffStore({
      paseoHome,
      serverId: "srv_test",
      now: () => new Date("2026-08-24T12:05:00.000Z"),
    });
    await restarted.initialize();

    expect(await restarted.listForAgent("agent-1")).toMatchObject([
      {
        turnRecordId,
        completedAt: "2026-08-24T12:05:00.000Z",
        outcome: "abandoned",
        startTree: start.treeOid,
        endTree: null,
      },
    ]);
    expect(git(repo, ["rev-parse", start.refName])).toBe(start.treeOid);
  });

  test("prunes every orphan in this server namespace and leaves other servers alone", async () => {
    const orphan = requireCapture(
      await captureWorktree({
        cwd: repo,
        paseoHome,
        serverId: "srv_test",
        captureId: turnCaptureId("agent-1", "orphan", "start"),
      }),
    );
    const treeOid = git(repo, ["rev-parse", "HEAD^{tree}"]);
    const otherServerRef = "refs/paseo/srv_other/turns/agent-1/other/start";
    const baselineRef = "refs/paseo/srv_test/baselines/manual";
    const legacyCaptureRef = "refs/paseo/srv_test/captures/legacy";
    const futureOrphanRef = "refs/paseo/srv_test/future/orphan";
    git(repo, ["update-ref", otherServerRef, treeOid]);
    git(repo, ["update-ref", baselineRef, treeOid]);
    git(repo, ["update-ref", legacyCaptureRef, treeOid]);
    git(repo, ["update-ref", futureOrphanRef, treeOid]);

    const store = new TurnDiffStore({ paseoHome, serverId: "srv_test" });
    await store.initialize();
    await pruneOrphanedPaseoCaptureRefs({
      paseoHome,
      serverId: "srv_test",
      referencedRefs: store.listCaptureRefs(),
    });

    expect(git(repo, ["for-each-ref", "--format=%(refname)", "refs/paseo"])).toBe(otherServerRef);
    expect(git(repo, ["for-each-ref", "--format=%(refname)", orphan.refName])).toBe("");
  });

  test.each([
    { edge: "start" as const, expectedOutcome: "captureFailed", reason: "missing_start_ref" },
    { edge: "end" as const, expectedOutcome: "captureFailed", reason: "missing_end_ref" },
  ])("marks a record when its $edge ref is missing", async (input) => {
    const gitCommonDir = git(repo, ["rev-parse", "--absolute-git-dir"]);
    const treeOid = git(repo, ["rev-parse", "HEAD^{tree}"]);
    const turnRecordId = `missing-${input.edge}`;
    const record: TurnDiffRecord = {
      turnRecordId,
      agentId: "agent-1",
      turnId: "provider-1",
      gitCommonDir,
      worktreeRoot: repo,
      startedAt: "2026-08-24T12:00:00.000Z",
      completedAt: "2026-08-24T12:01:00.000Z",
      outcome: "completed",
      startTree: treeOid,
      endTree: treeOid,
      captureFailureReason: null,
    };
    const recordDirectory = join(paseoHome, "turn-diffs", "records", "agent-1");
    mkdirSync(recordDirectory, { recursive: true });
    writeFileSync(join(recordDirectory, `${turnRecordId}.json`), JSON.stringify(record));
    if (input.edge === "end") {
      git(repo, [
        "update-ref",
        `refs/paseo/srv_test/${turnCaptureId("agent-1", turnRecordId, "start")}`,
        treeOid,
      ]);
    }

    const store = new TurnDiffStore({ paseoHome, serverId: "srv_test" });
    await store.initialize();

    expect(await store.get(turnRecordId)).toMatchObject({
      outcome: input.expectedOutcome,
      captureFailureReason: input.reason,
      ...(input.edge === "start" ? { startTree: null, endTree: null } : { endTree: null }),
    });
  });

  test("prunes records and both refs after 20 turns or 30 days", async () => {
    const gitCommonDir = git(repo, ["rev-parse", "--absolute-git-dir"]);
    const treeOid = git(repo, ["rev-parse", "HEAD^{tree}"]);
    const recordsDirectory = join(paseoHome, "turn-diffs", "records", "agent-1");
    mkdirSync(recordsDirectory, { recursive: true });
    for (let index = 0; index < 22; index += 1) {
      const turnRecordId = `retained-${String(index).padStart(2, "0")}`;
      const startedAt = new Date(Date.UTC(2026, 7, index + 1, 12)).toISOString();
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
          endTree: treeOid,
          captureFailureReason: null,
        } satisfies TurnDiffRecord),
      );
      for (const edge of ["start", "end"] as const) {
        git(repo, [
          "update-ref",
          `refs/paseo/srv_test/${turnCaptureId("agent-1", turnRecordId, edge)}`,
          treeOid,
        ]);
      }
    }
    const expiredRecordId = "expired-by-age";
    const expiredDirectory = join(paseoHome, "turn-diffs", "records", "agent-2");
    mkdirSync(expiredDirectory, { recursive: true });
    writeFileSync(
      join(expiredDirectory, `${expiredRecordId}.json`),
      JSON.stringify({
        turnRecordId: expiredRecordId,
        agentId: "agent-2",
        turnId: "provider-expired",
        gitCommonDir,
        worktreeRoot: repo,
        startedAt: "2026-07-01T12:00:00.000Z",
        completedAt: "2026-07-01T12:01:00.000Z",
        outcome: "completed",
        startTree: treeOid,
        endTree: treeOid,
        captureFailureReason: null,
      } satisfies TurnDiffRecord),
    );
    for (const edge of ["start", "end"] as const) {
      git(repo, [
        "update-ref",
        `refs/paseo/srv_test/${turnCaptureId("agent-2", expiredRecordId, edge)}`,
        treeOid,
      ]);
    }

    const store = new TurnDiffStore({
      paseoHome,
      serverId: "srv_test",
      now: () => new Date("2026-08-24T12:00:00.000Z"),
    });
    await store.initialize();

    expect((await store.listForAgent("agent-1")).map((record) => record.turnRecordId)).toEqual(
      Array.from({ length: 20 }, (_, offset) => `retained-${String(21 - offset).padStart(2, "0")}`),
    );
    expect(existsSync(join(recordsDirectory, "retained-00.json"))).toBe(false);
    expect(await store.listForAgent("agent-2")).toEqual([]);
    expect(existsSync(join(expiredDirectory, `${expiredRecordId}.json`))).toBe(false);
    expect(
      git(repo, [
        "for-each-ref",
        "--format=%(refname)",
        "refs/paseo/srv_test/turns/agent-1/retained-00",
      ]),
    ).toBe("");
    expect(
      git(repo, ["for-each-ref", "--format=%(refname)", "refs/paseo/srv_test/turns/agent-2"]),
    ).toBe("");
  });
});

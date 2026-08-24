import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ManualBaselineStore, type ManualBaseline } from "./baseline-store.js";

describe("ManualBaselineStore", () => {
  let paseoHome: string;

  beforeEach(async () => {
    paseoHome = await mkdtemp(join(tmpdir(), "turn-diff-baselines-"));
  });

  afterEach(async () => {
    await rm(paseoHome, { recursive: true, force: true });
  });

  test("replaces the manual baseline for one checkout", async () => {
    const store = new ManualBaselineStore(paseoHome);
    const first: ManualBaseline = {
      gitCommonDir: "/repo/.git",
      worktreeRoot: "/repo",
      treeOid: "a".repeat(40),
      refName: "refs/paseo/srv_test/captures/first",
      capturedAt: "2026-08-23T01:00:00.000Z",
    };
    const second: ManualBaseline = {
      ...first,
      treeOid: "b".repeat(40),
      refName: "refs/paseo/srv_test/captures/second",
      capturedAt: "2026-08-23T02:00:00.000Z",
    };

    expect(await store.replace(first)).toBeNull();
    expect(await store.replace(second)).toEqual(first);
    expect(
      await store.get({ gitCommonDir: first.gitCommonDir, worktreeRoot: first.worktreeRoot }),
    ).toEqual(second);
  });

  test("loads the manual baseline after a store restart", async () => {
    const baseline: ManualBaseline = {
      gitCommonDir: "/repo/.git",
      worktreeRoot: "/repo",
      treeOid: "c".repeat(40),
      refName: "refs/paseo/srv_test/captures/restart",
      capturedAt: "2026-08-23T03:00:00.000Z",
    };
    await new ManualBaselineStore(paseoHome).replace(baseline);

    const restartedStore = new ManualBaselineStore(paseoHome);

    expect(
      await restartedStore.get({
        gitCommonDir: baseline.gitCommonDir,
        worktreeRoot: baseline.worktreeRoot,
      }),
    ).toEqual(baseline);
  });
});

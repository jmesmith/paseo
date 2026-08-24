import { describe, expect, it } from "vitest";
import { isGitCompareMode, resolveChangesCompareMode } from "@/git/compare-mode";

describe("isGitCompareMode", () => {
  it("treats uncommitted and base as git compare modes", () => {
    expect(isGitCompareMode("uncommitted")).toBe(true);
    expect(isGitCompareMode("base")).toBe(true);
  });

  it("treats capture modes as not git compare modes", () => {
    expect(isGitCompareMode("checkpoint")).toBe(false);
    expect(isGitCompareMode("turn")).toBe(false);
  });
});

describe("resolveChangesCompareMode", () => {
  it("uses a checkpoint capture when the host advertises checkpoints", () => {
    expect(
      resolveChangesCompareMode({
        checkpointsEnabled: true,
        turnDiffsEnabled: false,
        captureSelection: { kind: "checkpoint" },
        gitDiffMode: "uncommitted",
      }),
    ).toBe("checkpoint");
  });

  it("keeps the git compare mode when checkpoints are off or unset", () => {
    expect(
      resolveChangesCompareMode({
        checkpointsEnabled: false,
        turnDiffsEnabled: false,
        captureSelection: { kind: "checkpoint" },
        gitDiffMode: "base",
      }),
    ).toBe("base");
    expect(
      resolveChangesCompareMode({
        checkpointsEnabled: true,
        turnDiffsEnabled: true,
        captureSelection: null,
        gitDiffMode: "uncommitted",
      }),
    ).toBe("uncommitted");
  });

  it("uses a pinned turn only when the host advertises turn diffs", () => {
    const captureSelection = { kind: "turn", agentId: "agent-1" } as const;
    expect(
      resolveChangesCompareMode({
        checkpointsEnabled: false,
        turnDiffsEnabled: true,
        captureSelection,
        gitDiffMode: "uncommitted",
      }),
    ).toBe("turn");
    expect(
      resolveChangesCompareMode({
        checkpointsEnabled: true,
        turnDiffsEnabled: false,
        captureSelection,
        gitDiffMode: "base",
      }),
    ).toBe("base");
  });
});

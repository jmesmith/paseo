import { describe, expect, it } from "vitest";
import {
  buildCheckoutDiffCompare,
  deriveGitCompareSelection,
  isGitCompareMode,
  isGitCompareSelection,
  resolveChangesCompareSelection,
} from "@/git/compare-mode";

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

describe("compare selections", () => {
  it("derives a git selection from checkout dirtiness", () => {
    expect(deriveGitCompareSelection(true)).toEqual({ kind: "uncommitted" });
    expect(deriveGitCompareSelection(false)).toEqual({ kind: "base" });
  });

  it("identifies only git selections as dirty-state-bound", () => {
    expect(isGitCompareSelection({ kind: "uncommitted" })).toBe(true);
    expect(isGitCompareSelection({ kind: "base" })).toBe(true);
    expect(isGitCompareSelection({ kind: "checkpoint" })).toBe(false);
    expect(isGitCompareSelection({ kind: "turn", agentId: "agent-1" })).toBe(false);
  });

  it("keeps a checkpoint selection when the host advertises checkpoints", () => {
    expect(
      resolveChangesCompareSelection({
        checkpointsEnabled: true,
        turnDiffsEnabled: false,
        selection: { kind: "checkpoint" },
        derivedGitSelection: { kind: "uncommitted" },
      }),
    ).toEqual({ kind: "checkpoint" });
  });

  it("falls back to the derived git selection when a capture feature is absent", () => {
    expect(
      resolveChangesCompareSelection({
        checkpointsEnabled: false,
        turnDiffsEnabled: false,
        selection: { kind: "checkpoint" },
        derivedGitSelection: { kind: "base" },
      }),
    ).toEqual({ kind: "base" });
    expect(
      resolveChangesCompareSelection({
        checkpointsEnabled: true,
        turnDiffsEnabled: false,
        selection: { kind: "turn", agentId: "agent-1" },
        derivedGitSelection: { kind: "uncommitted" },
      }),
    ).toEqual({ kind: "uncommitted" });
  });

  it("keeps the agent pinned in a supported latest-turn selection", () => {
    expect(
      resolveChangesCompareSelection({
        checkpointsEnabled: false,
        turnDiffsEnabled: true,
        selection: { kind: "turn", agentId: "agent-1" },
        derivedGitSelection: { kind: "uncommitted" },
      }),
    ).toEqual({ kind: "turn", agentId: "agent-1" });
  });

  it("binds a checkpoint compare to the current baseline tree", () => {
    const first = buildCheckoutDiffCompare({
      selection: { kind: "checkpoint" },
      baseRef: undefined,
      checkpointTreeOid: "baseline-a",
      ignoreWhitespace: true,
    });
    const replacement = buildCheckoutDiffCompare({
      selection: { kind: "checkpoint" },
      baseRef: undefined,
      checkpointTreeOid: "baseline-b",
      ignoreWhitespace: true,
    });

    expect(first).toEqual({
      mode: "checkpoint",
      treeOid: "baseline-a",
      ignoreWhitespace: true,
    });
    expect(replacement).toEqual({
      mode: "checkpoint",
      treeOid: "baseline-b",
      ignoreWhitespace: true,
    });
  });
});

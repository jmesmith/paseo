import { afterEach, describe, expect, it } from "vitest";
import { useCompareModeStore, resetCompareModeStoreForTests } from "@/git/compare-mode-store";
import {
  expireStaleDiffModeOverridesInState,
  setDiffModeOverrideInState,
  type DiffModeOverride,
  type ReviewDraftStoreState,
} from "@/review/state";

function emptyReviewState(): ReviewDraftStoreState {
  return { drafts: {}, diffModeOverrides: {} };
}

function makeOverride(
  input: Pick<DiffModeOverride, "mode" | "isDirtyAtSelection">,
): DiffModeOverride {
  return { serverId: "server-1", cwd: "/repo", ...input };
}

describe("compare-mode store", () => {
  afterEach(() => {
    resetCompareModeStoreForTests();
  });

  it("keeps a checkpoint selection when checkout dirtiness flips", () => {
    const scopeKey = "review:server-1:/repo:surface=panel";
    useCompareModeStore.getState().setCaptureSelection(scopeKey, { kind: "checkpoint" });

    let reviewState = setDiffModeOverrideInState(emptyReviewState(), {
      scopeKey,
      override: makeOverride({ mode: "base", isDirtyAtSelection: false }),
    });
    reviewState = expireStaleDiffModeOverridesInState(reviewState, {
      serverId: "server-1",
      cwd: "/repo",
      isDirty: true,
    });

    expect(reviewState.diffModeOverrides[scopeKey]).toBeUndefined();
    expect(useCompareModeStore.getState().selectionsByScope[scopeKey]).toEqual({
      kind: "checkpoint",
    });
  });

  it("does not put capture selections into git diffModeOverrides", () => {
    const scopeKey = "review:server-1:/repo:surface=panel";
    useCompareModeStore.getState().setCaptureSelection(scopeKey, { kind: "checkpoint" });

    const reviewState = emptyReviewState();
    const expired = expireStaleDiffModeOverridesInState(reviewState, {
      serverId: "server-1",
      cwd: "/repo",
      isDirty: true,
    });

    expect(expired).toBe(reviewState);
    expect(expired.diffModeOverrides).toEqual({});
    expect(useCompareModeStore.getState().selectionsByScope[scopeKey]?.kind).toBe("checkpoint");
  });

  it("pins the selected agent in a latest-turn selection", () => {
    const scopeKey = "review:server-1:/repo:surface=panel";
    useCompareModeStore.getState().setCaptureSelection(scopeKey, {
      kind: "turn",
      agentId: "agent-focused-at-selection",
    });

    expect(useCompareModeStore.getState().selectionsByScope[scopeKey]).toEqual({
      kind: "turn",
      agentId: "agent-focused-at-selection",
    });
  });
});

export type GitCompareMode = "uncommitted" | "base";
export type CaptureCompareMode = "checkpoint" | "turn";
export type ChangesCompareMode = GitCompareMode | CaptureCompareMode;

export type GitCompareSelection = { kind: "uncommitted" } | { kind: "base" };
export type CaptureCompareSelection =
  | { kind: "checkpoint" }
  | { kind: "turn"; agentId: string; turnId?: string };
export type ChangesCompareSelection = GitCompareSelection | CaptureCompareSelection;

const UNCOMMITTED_SELECTION: GitCompareSelection = { kind: "uncommitted" };
const BASE_SELECTION: GitCompareSelection = { kind: "base" };

export function isGitCompareMode(mode: ChangesCompareMode): mode is GitCompareMode {
  return mode === "uncommitted" || mode === "base";
}

export function isGitCompareSelection(
  selection: ChangesCompareSelection,
): selection is GitCompareSelection {
  return isGitCompareMode(selection.kind);
}

export function deriveGitCompareSelection(hasUncommittedChanges: boolean): GitCompareSelection {
  return hasUncommittedChanges ? UNCOMMITTED_SELECTION : BASE_SELECTION;
}

interface ResolveChangesCompareSelectionInput {
  checkpointsEnabled: boolean;
  turnDiffsEnabled: boolean;
  selection: ChangesCompareSelection;
  derivedGitSelection: GitCompareSelection;
}

export function resolveChangesCompareSelection(
  input: ResolveChangesCompareSelectionInput,
): ChangesCompareSelection {
  if (input.selection.kind === "checkpoint" && !input.checkpointsEnabled) {
    return input.derivedGitSelection;
  }
  if (input.selection.kind === "turn" && !input.turnDiffsEnabled) {
    return input.derivedGitSelection;
  }
  return input.selection;
}

export function buildCheckoutDiffCompare(input: {
  selection: ChangesCompareSelection;
  baseRef: string | undefined;
  checkpointTreeOid: string | undefined;
  ignoreWhitespace: boolean;
}): CheckoutDiffCompare {
  const ignoreWhitespace = input.ignoreWhitespace ? true : undefined;
  if (input.selection.kind === "turn") {
    return {
      mode: "turn",
      agentId: input.selection.agentId,
      ...(input.selection.turnId ? { turnId: input.selection.turnId } : {}),
      ...(ignoreWhitespace ? { ignoreWhitespace } : {}),
    };
  }
  if (input.selection.kind === "checkpoint") {
    return {
      mode: "checkpoint",
      ...(input.checkpointTreeOid ? { treeOid: input.checkpointTreeOid } : {}),
      ...(ignoreWhitespace ? { ignoreWhitespace } : {}),
    };
  }
  if (input.selection.kind === "base") {
    return {
      mode: "base",
      ...(input.baseRef ? { baseRef: input.baseRef } : {}),
      ...(ignoreWhitespace ? { ignoreWhitespace } : {}),
    };
  }
  return {
    mode: "uncommitted",
    ...(ignoreWhitespace ? { ignoreWhitespace } : {}),
  };
}
import type { CheckoutDiffCompare } from "@getpaseo/protocol/messages";

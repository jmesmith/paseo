export type GitCompareMode = "uncommitted" | "base";
export type CaptureCompareMode = "checkpoint" | "turn";
export type ChangesCompareMode = GitCompareMode | CaptureCompareMode;

export type CaptureCompareSelection =
  | { kind: "checkpoint" }
  | { kind: "turn"; agentId: string; turnId?: string };

export function isGitCompareMode(mode: ChangesCompareMode): mode is GitCompareMode {
  return mode === "uncommitted" || mode === "base";
}

interface ResolveChangesCompareModeInput {
  checkpointsEnabled: boolean;
  turnDiffsEnabled: boolean;
  captureSelection: CaptureCompareSelection | null;
  gitDiffMode: GitCompareMode;
}

export function resolveChangesCompareMode(
  input: ResolveChangesCompareModeInput,
): ChangesCompareMode {
  if (input.checkpointsEnabled && input.captureSelection?.kind === "checkpoint") {
    return "checkpoint";
  }
  if (input.turnDiffsEnabled && input.captureSelection?.kind === "turn") {
    return "turn";
  }
  return input.gitDiffMode;
}

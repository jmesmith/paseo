export type GitCompareMode = "uncommitted" | "base";
export type CaptureCompareMode = "checkpoint" | "turn";
export type ChangesCompareMode = GitCompareMode | CaptureCompareMode;

export type CaptureCompareSelection =
  | { kind: "checkpoint" }
  | { kind: "turn"; agentId: string; turnId?: string };

export function isGitCompareMode(mode: ChangesCompareMode): mode is GitCompareMode {
  return mode === "uncommitted" || mode === "base";
}

export function resolveChangesCompareMode(
  checkpointsEnabled: boolean,
  captureSelection: CaptureCompareSelection | null,
  gitDiffMode: GitCompareMode,
): ChangesCompareMode {
  if (checkpointsEnabled && captureSelection?.kind === "checkpoint") {
    return "checkpoint";
  }
  return gitDiffMode;
}

import {
  deriveGitCompareSelection,
  isGitCompareSelection,
  type ChangesCompareSelection,
} from "@/git/compare-mode";

export interface WorkingDiffComparisonOverride {
  serverId: string;
  cwd: string;
  selection: ChangesCompareSelection;
  isDirtyAtSelection?: boolean;
}

export interface WorkingDiffComparisonState {
  overrides: Record<string, WorkingDiffComparisonOverride>;
}

export interface WorkingDiffCheckoutIdentity {
  serverId: string;
  workspaceId?: string | null;
  cwd: string;
}

function normalizeCwd(cwd: string): string {
  const trimmed = cwd.trim();
  return trimmed === "/" ? trimmed : trimmed.replace(/\/+$/, "");
}

export function workingDiffComparisonKey(input: WorkingDiffCheckoutIdentity): string {
  const workspaceId = input.workspaceId?.trim();
  const checkout = workspaceId
    ? `workspace=${encodeURIComponent(workspaceId)}`
    : `cwd=${encodeURIComponent(normalizeCwd(input.cwd))}`;
  return `working-diff:server=${encodeURIComponent(input.serverId.trim())}:${checkout}`;
}

export function selectWorkingDiffComparisonInState(
  state: WorkingDiffComparisonState,
  input: WorkingDiffCheckoutIdentity & {
    selection: ChangesCompareSelection;
    isDirty: boolean;
  },
): WorkingDiffComparisonState {
  return {
    overrides: {
      ...state.overrides,
      [workingDiffComparisonKey(input)]: {
        serverId: input.serverId.trim(),
        cwd: normalizeCwd(input.cwd),
        selection: input.selection,
        ...(isGitCompareSelection(input.selection) ? { isDirtyAtSelection: input.isDirty } : {}),
      },
    },
  };
}

export function resolveWorkingDiffComparisonFromState(
  state: WorkingDiffComparisonState,
  input: WorkingDiffCheckoutIdentity & { isDirty: boolean },
): ChangesCompareSelection {
  const override = state.overrides[workingDiffComparisonKey(input)];
  if (
    override &&
    (!isGitCompareSelection(override.selection) || override.isDirtyAtSelection === input.isDirty)
  ) {
    return override.selection;
  }
  return deriveGitCompareSelection(input.isDirty);
}

export function expireWorkingDiffComparisonsInState(
  state: WorkingDiffComparisonState,
  input: { serverId: string; cwd: string; isDirty: boolean },
): WorkingDiffComparisonState {
  const staleKeys = Object.entries(state.overrides)
    .filter(
      ([, override]) =>
        override.serverId === input.serverId.trim() &&
        override.cwd === normalizeCwd(input.cwd) &&
        isGitCompareSelection(override.selection) &&
        override.isDirtyAtSelection !== input.isDirty,
    )
    .map(([key]) => key);
  return removeOverrides(state, staleKeys);
}

export function resetCheckpointComparisonsInState(
  state: WorkingDiffComparisonState,
  input: { serverId: string; cwd: string },
): WorkingDiffComparisonState {
  const staleKeys = Object.entries(state.overrides)
    .filter(
      ([, override]) =>
        override.serverId === input.serverId.trim() &&
        override.cwd === normalizeCwd(input.cwd) &&
        override.selection.kind === "checkpoint",
    )
    .map(([key]) => key);
  return removeOverrides(state, staleKeys);
}

export function resetUnsupportedCaptureComparisonsInState(
  state: WorkingDiffComparisonState,
  input: {
    serverId: string;
    checkpointsAvailable: boolean;
    turnDiffsAvailable: boolean;
  },
): WorkingDiffComparisonState {
  const staleKeys = Object.entries(state.overrides)
    .filter(([, override]) => {
      if (override.serverId !== input.serverId.trim()) return false;
      return (
        (override.selection.kind === "checkpoint" && !input.checkpointsAvailable) ||
        (override.selection.kind === "turn" && !input.turnDiffsAvailable)
      );
    })
    .map(([key]) => key);
  return removeOverrides(state, staleKeys);
}

function removeOverrides(
  state: WorkingDiffComparisonState,
  keys: readonly string[],
): WorkingDiffComparisonState {
  if (keys.length === 0) return state;
  const overrides = { ...state.overrides };
  for (const key of keys) delete overrides[key];
  return { overrides };
}

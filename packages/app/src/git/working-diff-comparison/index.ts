import { useCallback } from "react";
import { create } from "zustand";
import type { ChangesCompareSelection } from "@/git/compare-mode";
import {
  expireWorkingDiffComparisonsInState,
  resetCheckpointComparisonsInState,
  resetUnsupportedCaptureComparisonsInState,
  resolveWorkingDiffComparisonFromState,
  selectWorkingDiffComparisonInState,
  type WorkingDiffCheckoutIdentity,
  type WorkingDiffComparisonState,
} from "./state";

interface WorkingDiffComparisonStore extends WorkingDiffComparisonState {
  select: (
    input: WorkingDiffCheckoutIdentity & {
      selection: ChangesCompareSelection;
      isDirty: boolean;
    },
  ) => void;
}

const useWorkingDiffComparisonStore = create<WorkingDiffComparisonStore>((set) => ({
  overrides: {},
  select: (input) => set((state) => selectWorkingDiffComparisonInState(state, input)),
}));

export function useWorkingDiffComparison(
  input: WorkingDiffCheckoutIdentity & { isDirty: boolean },
): {
  selection: ChangesCompareSelection;
  selectSelection: (selection: ChangesCompareSelection) => void;
} {
  const { serverId, workspaceId, cwd, isDirty } = input;
  const selection = useWorkingDiffComparisonStore((state) =>
    resolveWorkingDiffComparisonFromState(state, { serverId, workspaceId, cwd, isDirty }),
  );
  const select = useWorkingDiffComparisonStore((state) => state.select);
  const selectSelection = useCallback(
    (next: ChangesCompareSelection) =>
      select({ serverId, workspaceId, cwd, isDirty, selection: next }),
    [cwd, isDirty, select, serverId, workspaceId],
  );
  return { selection, selectSelection };
}

export function selectWorkingDiffComparison(
  input: WorkingDiffCheckoutIdentity & {
    selection: ChangesCompareSelection;
    isDirty: boolean;
  },
): void {
  useWorkingDiffComparisonStore.getState().select(input);
}

export function resolveWorkingDiffComparison(
  input: WorkingDiffCheckoutIdentity & { isDirty: boolean },
): ChangesCompareSelection {
  return resolveWorkingDiffComparisonFromState(useWorkingDiffComparisonStore.getState(), input);
}

export function expireWorkingDiffComparisons(input: {
  serverId: string;
  cwd: string;
  isDirty: boolean;
}): void {
  useWorkingDiffComparisonStore.setState((state) =>
    expireWorkingDiffComparisonsInState(state, input),
  );
}

export function resetCheckpointComparisons(input: { serverId: string; cwd: string }): void {
  useWorkingDiffComparisonStore.setState((state) =>
    resetCheckpointComparisonsInState(state, input),
  );
}

export function resetUnsupportedCaptureComparisons(input: {
  serverId: string;
  checkpointsAvailable: boolean;
  turnDiffsAvailable: boolean;
}): void {
  useWorkingDiffComparisonStore.setState((state) =>
    resetUnsupportedCaptureComparisonsInState(state, input),
  );
}

export function resetWorkingDiffComparisons(): void {
  useWorkingDiffComparisonStore.setState({ overrides: {} });
}

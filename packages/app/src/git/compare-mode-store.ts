import { create } from "zustand";
import type { CaptureCompareSelection } from "@/git/compare-mode";

interface CompareModeStoreState {
  selectionsByScope: Record<string, CaptureCompareSelection>;
  setCaptureSelection: (scopeKey: string, selection: CaptureCompareSelection | null) => void;
}

export const useCompareModeStore = create<CompareModeStoreState>((set) => ({
  selectionsByScope: {},
  setCaptureSelection: (scopeKey, selection) => {
    set((state) => {
      if (selection === null) {
        if (!(scopeKey in state.selectionsByScope)) {
          return state;
        }
        const nextSelections = { ...state.selectionsByScope };
        delete nextSelections[scopeKey];
        return { selectionsByScope: nextSelections };
      }
      const current = state.selectionsByScope[scopeKey];
      if (
        current &&
        current.kind === selection.kind &&
        (current.kind === "checkpoint" ||
          (selection.kind === "turn" &&
            current.agentId === selection.agentId &&
            current.turnId === selection.turnId))
      ) {
        return state;
      }
      return {
        selectionsByScope: {
          ...state.selectionsByScope,
          [scopeKey]: selection,
        },
      };
    });
  },
}));

export function useCaptureCompareSelection(scopeKey: string): CaptureCompareSelection | null {
  return useCompareModeStore((state) => state.selectionsByScope[scopeKey] ?? null);
}

export function resetCompareModeStoreForTests(): void {
  useCompareModeStore.setState({ selectionsByScope: {} });
}

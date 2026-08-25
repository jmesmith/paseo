import { useCallback, useEffect, useMemo } from "react";
import {
  buildWorkspaceAttachmentScopeKey,
  useWorkspaceAttachmentsStore,
} from "@/attachments/workspace-attachments-store";
import {
  buildCompareSelectionScopeKey,
  buildReviewDraftKey,
  useInlineReviewController,
  useResetUnsupportedCaptureSelection,
  useResolvedCompareSelection,
  useReviewAttachmentSnapshot,
  useSetDiffModeOverride,
} from "@/review";
import {
  deriveGitCompareSelection,
  isGitCompareMode,
  resolveChangesCompareSelection,
  type ChangesCompareMode,
} from "@/git/compare-mode";
import { type CheckoutDiffCompare, useCheckoutDiffQuery } from "@/git/use-diff-query";
import { useCheckoutStatusQuery, type CheckoutStatusPayload } from "@/git/use-status-query";
import { useSessionStore } from "@/stores/session-store";

interface UseWorkingDiffOptions {
  serverId: string;
  workspaceId?: string;
  cwd: string;
  ignoreWhitespace: boolean;
  enabled: boolean;
  queryScope?: string;
  modeScope: string;
  focusedAgentId: string | null;
}

function readCheckoutGitFacts(
  status: CheckoutStatusPayload | undefined,
  isStatusError: boolean,
  statusError: unknown,
) {
  const gitStatus = status && status.isGit ? status : null;
  return {
    gitStatus,
    isGit: Boolean(gitStatus),
    notGit: status !== null && status !== undefined && !status.isGit && !status.error,
    statusErrorMessage:
      status?.error?.message ??
      (isStatusError && statusError instanceof Error ? statusError.message : null),
    baseRef: gitStatus?.baseRef ?? undefined,
    hasUncommittedChanges: Boolean(gitStatus?.isDirty),
    currentBranchName:
      gitStatus?.currentBranch && gitStatus.currentBranch !== "HEAD"
        ? gitStatus.currentBranch
        : null,
  };
}

// Capture modes have no review drafts; an inert key keeps the controller
// mounted without adopting a git compare's draft.
function resolveReviewDraftKey(input: {
  gitCompare: boolean;
  compareMode: ChangesCompareMode;
  selectionScopeKey: string;
  serverId: string;
  workspaceId: string | null | undefined;
  cwd: string;
  baseRef: string | undefined;
  ignoreWhitespace: boolean;
}): string {
  if (!input.gitCompare || !isGitCompareMode(input.compareMode)) {
    return `${input.selectionScopeKey}:inactive-review`;
  }
  return buildReviewDraftKey({
    serverId: input.serverId,
    workspaceId: input.workspaceId,
    cwd: input.cwd,
    mode: input.compareMode,
    baseRef: input.baseRef,
    ignoreWhitespace: input.ignoreWhitespace,
  });
}

export function useWorkingDiff({
  serverId,
  workspaceId,
  cwd,
  ignoreWhitespace,
  enabled,
  queryScope,
  modeScope,
  focusedAgentId,
}: UseWorkingDiffOptions) {
  const {
    status,
    isLoading: isStatusLoading,
    isError: isStatusError,
    error: statusError,
  } = useCheckoutStatusQuery({ serverId, cwd });
  const { isGit, notGit, statusErrorMessage, baseRef, hasUncommittedChanges, currentBranchName } =
    readCheckoutGitFacts(status ?? undefined, isStatusError, statusError);
  const checkpointsAvailable = useSessionStore((state) => {
    const serverInfo = state.sessions[serverId]?.serverInfo ?? null;
    return serverInfo ? serverInfo.features?.checkoutCheckpoints === true : null;
  });
  const turnDiffsAvailable = useSessionStore((state) => {
    const serverInfo = state.sessions[serverId]?.serverInfo ?? null;
    return serverInfo ? serverInfo.features?.turnDiffs === true : null;
  });
  const checkpointsEnabled = checkpointsAvailable === true;
  const turnDiffsEnabled = turnDiffsAvailable === true;

  const selectionScopeKey = useMemo(
    () =>
      buildCompareSelectionScopeKey({
        serverId,
        workspaceId,
        cwd,
        surface: modeScope,
      }),
    [cwd, modeScope, serverId, workspaceId],
  );
  const selectedCompare = useResolvedCompareSelection({
    scopeKey: selectionScopeKey,
    hasUncommittedChanges,
  });
  const derivedGitSelection = useMemo(
    () => deriveGitCompareSelection(hasUncommittedChanges),
    [hasUncommittedChanges],
  );
  const compareSelection = resolveChangesCompareSelection({
    checkpointsEnabled,
    turnDiffsEnabled,
    selection: selectedCompare,
    derivedGitSelection,
  });
  const compareMode = compareSelection.kind;
  const setDiffModeOverride = useSetDiffModeOverride();
  const resetUnsupportedCaptureSelection = useResetUnsupportedCaptureSelection();
  useEffect(() => {
    resetUnsupportedCaptureSelection({
      scopeKey: selectionScopeKey,
      serverId,
      cwd,
      hasUncommittedChanges,
      checkpointsAvailable,
      turnDiffsAvailable,
    });
  }, [
    checkpointsAvailable,
    cwd,
    hasUncommittedChanges,
    resetUnsupportedCaptureSelection,
    selectionScopeKey,
    serverId,
    turnDiffsAvailable,
  ]);
  const selectGitDiffMode = useCallback(
    (nextMode: "uncommitted" | "base") => {
      setDiffModeOverride({
        scopeKey: selectionScopeKey,
        override: {
          serverId,
          cwd,
          selection: { kind: nextMode },
          isDirtyAtSelection: hasUncommittedChanges,
        },
      });
    },
    [cwd, hasUncommittedChanges, selectionScopeKey, serverId, setDiffModeOverride],
  );
  const selectUncommitted = useCallback(
    () => selectGitDiffMode("uncommitted"),
    [selectGitDiffMode],
  );
  const selectBase = useCallback(() => selectGitDiffMode("base"), [selectGitDiffMode]);
  const selectDerivedGit = useCallback(
    () => selectGitDiffMode(derivedGitSelection.kind),
    [derivedGitSelection.kind, selectGitDiffMode],
  );
  const selectCheckpoint = useCallback(() => {
    setDiffModeOverride({
      scopeKey: selectionScopeKey,
      override: { serverId, cwd, selection: { kind: "checkpoint" } },
    });
  }, [cwd, selectionScopeKey, serverId, setDiffModeOverride]);
  const selectTurn = useCallback(() => {
    if (!focusedAgentId) {
      return;
    }
    setDiffModeOverride({
      scopeKey: selectionScopeKey,
      override: {
        serverId,
        cwd,
        selection: { kind: "turn", agentId: focusedAgentId },
      },
    });
  }, [cwd, focusedAgentId, selectionScopeKey, serverId, setDiffModeOverride]);

  const gitCompare = isGitCompareMode(compareMode);
  const diffCompare = useMemo<CheckoutDiffCompare>(() => {
    const whitespace = ignoreWhitespace ? { ignoreWhitespace: true } : {};
    if (compareSelection.kind === "turn") {
      return {
        mode: "turn",
        agentId: compareSelection.agentId,
        ...(compareSelection.turnId ? { turnId: compareSelection.turnId } : {}),
        ...whitespace,
      };
    }
    if (compareSelection.kind === "base") {
      return {
        mode: "base",
        ...(baseRef ? { baseRef } : {}),
        ...whitespace,
      };
    }
    return { mode: compareSelection.kind, ...whitespace };
  }, [baseRef, compareSelection, ignoreWhitespace]);
  const {
    files,
    payloadError: diffPayloadError,
    diffTooLarge,
    turnState,
    isLoading: isDiffLoading,
  } = useCheckoutDiffQuery({
    serverId,
    cwd,
    compare: diffCompare,
    enabled: enabled && isGit,
    queryScope,
  });
  const reviewDraftKey = useMemo(
    () =>
      resolveReviewDraftKey({
        gitCompare,
        compareMode,
        selectionScopeKey,
        serverId,
        workspaceId,
        cwd,
        baseRef,
        ignoreWhitespace,
      }),
    [
      baseRef,
      compareMode,
      cwd,
      gitCompare,
      ignoreWhitespace,
      selectionScopeKey,
      serverId,
      workspaceId,
    ],
  );
  const reviewActions = useInlineReviewController({ reviewDraftKey });
  const reviewAttachment = useReviewAttachmentSnapshot({
    key: reviewDraftKey,
    diffFiles: gitCompare ? files : [],
    cwd,
    mode: gitCompare ? compareMode : "uncommitted",
    baseRef,
  });

  return {
    status,
    isStatusLoading,
    isGit,
    notGit,
    statusErrorMessage,
    baseRef,
    currentBranchName,
    diffMode: compareMode,
    selectUncommitted,
    selectBase,
    selectDerivedGit,
    selectCheckpoint,
    selectTurn,
    files,
    diffPayloadError,
    diffTooLarge,
    turnState,
    isDiffLoading,
    reviewActions,
    reviewAttachment,
  };
}

export function usePublishWorkingDiffAttachment({
  serverId,
  workspaceId,
  cwd,
  attachment,
  enabled,
}: {
  serverId: string;
  workspaceId?: string;
  cwd: string;
  attachment: ReturnType<typeof useWorkingDiff>["reviewAttachment"];
  enabled: boolean;
}) {
  const scopeKey = useMemo(
    () => buildWorkspaceAttachmentScopeKey({ serverId, workspaceId, cwd }),
    [cwd, serverId, workspaceId],
  );
  const setWorkspaceAttachments = useWorkspaceAttachmentsStore(
    (state) => state.setWorkspaceAttachments,
  );
  const clearWorkspaceAttachments = useWorkspaceAttachmentsStore(
    (state) => state.clearWorkspaceAttachments,
  );

  useEffect(() => {
    if (!enabled) {
      return;
    }
    const attachments = attachment ? [attachment] : [];
    setWorkspaceAttachments({ scopeKey, attachments });
    return () => {
      const current = useWorkspaceAttachmentsStore.getState().attachmentsByScope[scopeKey];
      if (current === attachments) {
        clearWorkspaceAttachments({ scopeKey });
      }
    };
  }, [attachment, clearWorkspaceAttachments, enabled, scopeKey, setWorkspaceAttachments]);
}

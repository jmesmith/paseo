import { useCallback, useEffect, useMemo } from "react";
import {
  buildWorkspaceAttachmentScopeKey,
  useWorkspaceAttachmentsStore,
} from "@/attachments/workspace-attachments-store";
import {
  buildReviewDraftKey,
  buildReviewDraftScopeKey,
  useInlineReviewController,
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
import { useCheckoutDiffQuery } from "@/git/use-diff-query";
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
  modeScopeKey: string;
  serverId: string;
  workspaceId: string | null | undefined;
  cwd: string;
  baseRef: string | undefined;
  ignoreWhitespace: boolean;
}): string {
  if (!input.gitCompare || !isGitCompareMode(input.compareMode)) {
    return `${input.modeScopeKey}:inactive-review`;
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
  const serverInfo = useSessionStore((state) => state.sessions[serverId]?.serverInfo ?? null);
  const checkpointsAvailable = serverInfo
    ? serverInfo.features?.checkoutCheckpoints === true
    : null;
  const turnDiffsAvailable = serverInfo ? serverInfo.features?.turnDiffs === true : null;
  const checkpointsEnabled = checkpointsAvailable === true;
  const turnDiffsEnabled = turnDiffsAvailable === true;

  const reviewDraftScopeKey = useMemo(
    () =>
      buildReviewDraftScopeKey({
        serverId,
        workspaceId,
        cwd,
        baseRef,
        ignoreWhitespace,
      }),
    [baseRef, cwd, ignoreWhitespace, serverId, workspaceId],
  );
  const modeScopeKey = `${reviewDraftScopeKey}:surface=${encodeURIComponent(modeScope)}`;
  const selectedCompare = useResolvedCompareSelection({
    scopeKey: modeScopeKey,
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
  const captureSelectionUnsupported =
    (selectedCompare.kind === "checkpoint" && checkpointsAvailable === false) ||
    (selectedCompare.kind === "turn" && turnDiffsAvailable === false);
  useEffect(() => {
    if (!captureSelectionUnsupported) {
      return;
    }
    setDiffModeOverride({
      scopeKey: modeScopeKey,
      override: {
        serverId,
        cwd,
        selection: derivedGitSelection,
        isDirtyAtSelection: hasUncommittedChanges,
      },
    });
  }, [
    captureSelectionUnsupported,
    cwd,
    derivedGitSelection,
    hasUncommittedChanges,
    modeScopeKey,
    serverId,
    setDiffModeOverride,
  ]);
  const selectGitDiffMode = useCallback(
    (nextMode: "uncommitted" | "base") => {
      setDiffModeOverride({
        scopeKey: modeScopeKey,
        override: {
          serverId,
          cwd,
          selection: { kind: nextMode },
          isDirtyAtSelection: hasUncommittedChanges,
        },
      });
    },
    [cwd, hasUncommittedChanges, modeScopeKey, serverId, setDiffModeOverride],
  );
  const selectUncommitted = useCallback(
    () => selectGitDiffMode("uncommitted"),
    [selectGitDiffMode],
  );
  const selectBase = useCallback(() => selectGitDiffMode("base"), [selectGitDiffMode]);
  const selectCheckpoint = useCallback(() => {
    setDiffModeOverride({
      scopeKey: modeScopeKey,
      override: { serverId, cwd, selection: { kind: "checkpoint" } },
    });
  }, [cwd, modeScopeKey, serverId, setDiffModeOverride]);
  const selectTurn = useCallback(() => {
    if (!focusedAgentId) {
      return;
    }
    setDiffModeOverride({
      scopeKey: modeScopeKey,
      override: {
        serverId,
        cwd,
        selection: { kind: "turn", agentId: focusedAgentId },
      },
    });
  }, [cwd, focusedAgentId, modeScopeKey, serverId, setDiffModeOverride]);

  const gitCompare = isGitCompareMode(compareMode);
  const turnSelection = compareSelection.kind === "turn" ? compareSelection : null;
  const {
    files,
    payloadError: diffPayloadError,
    diffTooLarge,
    turnState,
    isLoading: isDiffLoading,
  } = useCheckoutDiffQuery({
    serverId,
    cwd,
    mode: compareMode,
    baseRef,
    ignoreWhitespace,
    agentId: turnSelection?.agentId,
    turnId: turnSelection?.turnId,
    enabled: enabled && isGit,
    queryScope,
  });
  const reviewDraftKey = useMemo(
    () =>
      resolveReviewDraftKey({
        gitCompare,
        compareMode,
        modeScopeKey,
        serverId,
        workspaceId,
        cwd,
        baseRef,
        ignoreWhitespace,
      }),
    [baseRef, compareMode, cwd, gitCompare, ignoreWhitespace, modeScopeKey, serverId, workspaceId],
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

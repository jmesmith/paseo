import { useCallback, useEffect, useMemo } from "react";
import {
  buildWorkspaceAttachmentScopeKey,
  useWorkspaceAttachmentsStore,
} from "@/attachments/workspace-attachments-store";
import {
  buildReviewDraftKey,
  buildReviewDraftScopeKey,
  useInlineReviewController,
  useResolvedDiffMode,
  useReviewAttachmentSnapshot,
  useSetDiffModeOverride,
} from "@/review";
import {
  isGitCompareMode,
  resolveChangesCompareMode,
  type ChangesCompareMode,
} from "@/git/compare-mode";
import { useCaptureCompareSelection, useCompareModeStore } from "@/git/compare-mode-store";
import { useCheckoutDiffQuery } from "@/git/use-diff-query";
import { useCheckoutStatusQuery, type CheckoutStatusPayload } from "@/git/use-status-query";
import { useHostFeature } from "@/runtime/host-features";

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
  const checkpointsEnabled = useHostFeature(serverId, "checkoutCheckpoints");
  const turnDiffsEnabled = useHostFeature(serverId, "turnDiffs");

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
  const gitDiffMode = useResolvedDiffMode({
    scopeKey: modeScopeKey,
    hasUncommittedChanges,
  });
  const captureSelection = useCaptureCompareSelection(modeScopeKey);
  const setCaptureSelection = useCompareModeStore((state) => state.setCaptureSelection);
  const compareMode = resolveChangesCompareMode({
    checkpointsEnabled,
    turnDiffsEnabled,
    captureSelection,
    gitDiffMode,
  });
  const setDiffModeOverride = useSetDiffModeOverride();
  const selectGitDiffMode = useCallback(
    (nextMode: "uncommitted" | "base") => {
      setCaptureSelection(modeScopeKey, null);
      setDiffModeOverride({
        scopeKey: modeScopeKey,
        override: {
          serverId,
          cwd,
          mode: nextMode,
          isDirtyAtSelection: hasUncommittedChanges,
        },
      });
    },
    [cwd, hasUncommittedChanges, modeScopeKey, serverId, setCaptureSelection, setDiffModeOverride],
  );
  const selectUncommitted = useCallback(
    () => selectGitDiffMode("uncommitted"),
    [selectGitDiffMode],
  );
  const selectBase = useCallback(() => selectGitDiffMode("base"), [selectGitDiffMode]);
  const selectCheckpoint = useCallback(() => {
    setCaptureSelection(modeScopeKey, { kind: "checkpoint" });
  }, [modeScopeKey, setCaptureSelection]);
  const selectTurn = useCallback(() => {
    if (!focusedAgentId) {
      return;
    }
    setCaptureSelection(modeScopeKey, { kind: "turn", agentId: focusedAgentId });
  }, [focusedAgentId, modeScopeKey, setCaptureSelection]);

  const gitCompare = isGitCompareMode(compareMode);
  const turnSelection =
    compareMode === "turn" && captureSelection?.kind === "turn" ? captureSelection : null;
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

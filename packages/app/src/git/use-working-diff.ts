import { useCallback, useEffect, useMemo } from "react";
import {
  buildWorkspaceAttachmentScopeKey,
  useWorkspaceAttachmentsStore,
} from "@/attachments/workspace-attachments-store";
import {
  buildReviewDraftKey,
  useInlineReviewController,
  useReviewAttachmentSnapshot,
} from "@/review";
import {
  buildCheckoutDiffCompare,
  deriveGitCompareSelection,
  resolveChangesCompareSelection,
  type ChangesCompareSelection,
} from "@/git/compare-mode";
import { type CheckoutDiffCompare, useCheckoutDiffQuery } from "@/git/use-diff-query";
import { useCheckoutStatusQuery, type CheckoutStatusPayload } from "@/git/use-status-query";
import { useWorkingDiffComparison } from "@/git/working-diff-comparison";
import { useSessionStore } from "@/stores/session-store";

interface UseWorkingDiffOptions {
  serverId: string;
  workspaceId?: string;
  cwd: string;
  ignoreWhitespace: boolean;
  enabled: boolean;
  queryScope?: string;
  focusedAgentId: string | null;
}

function readCheckoutGitFacts(
  status: CheckoutStatusPayload | undefined,
  isStatusError: boolean,
  statusError: unknown,
) {
  const gitStatus = status && status.isGit ? status : null;
  return {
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

function resolveReviewCaptureId(input: {
  selection: ChangesCompareSelection;
  captureBaseTreeOid: string | undefined;
  checkpointTreeOid: string | undefined;
}): string | undefined {
  if (input.selection.kind === "checkpoint") {
    return input.checkpointTreeOid;
  }
  if (input.selection.kind === "turn") {
    return [
      `agent=${input.selection.agentId}`,
      `turn=${input.selection.turnId ?? "latest"}`,
      `tree=${input.captureBaseTreeOid ?? "pending"}`,
    ].join(":");
  }
  return undefined;
}

function resolveReviewDraftKey(input: {
  compareSelection: ChangesCompareSelection;
  captureBaseTreeOid: string | undefined;
  checkpointTreeOid: string | undefined;
  serverId: string;
  workspaceId: string | null | undefined;
  cwd: string;
  baseRef: string | undefined;
  ignoreWhitespace: boolean;
}): string {
  return buildReviewDraftKey({
    serverId: input.serverId,
    workspaceId: input.workspaceId,
    cwd: input.cwd,
    mode: input.compareSelection.kind,
    baseRef: input.baseRef,
    captureId: resolveReviewCaptureId({
      selection: input.compareSelection,
      captureBaseTreeOid: input.captureBaseTreeOid,
      checkpointTreeOid: input.checkpointTreeOid,
    }),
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

  const { selection: selectedCompare, selectSelection } = useWorkingDiffComparison({
    serverId,
    workspaceId,
    cwd,
    isDirty: hasUncommittedChanges,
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
  const selectUncommitted = useCallback(
    () => selectSelection({ kind: "uncommitted" }),
    [selectSelection],
  );
  const selectBase = useCallback(() => selectSelection({ kind: "base" }), [selectSelection]);
  const selectDerivedGit = useCallback(
    () => selectSelection(derivedGitSelection),
    [derivedGitSelection, selectSelection],
  );
  const selectCheckpoint = useCallback(
    () => selectSelection({ kind: "checkpoint" }),
    [selectSelection],
  );
  const selectTurn = useCallback(() => {
    if (focusedAgentId) {
      selectSelection({ kind: "turn", agentId: focusedAgentId });
    }
  }, [focusedAgentId, selectSelection]);

  const diffCompare = useMemo<CheckoutDiffCompare>(
    () =>
      buildCheckoutDiffCompare({
        selection: compareSelection,
        baseRef,
        checkpointTreeOid: status?.checkpointBaseline?.treeOid,
        ignoreWhitespace,
      }),
    [baseRef, compareSelection, ignoreWhitespace, status?.checkpointBaseline?.treeOid],
  );
  const {
    files,
    payloadError: diffPayloadError,
    diffTooLarge,
    baseTreeOid: captureBaseTreeOid,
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
        compareSelection,
        captureBaseTreeOid,
        checkpointTreeOid: status?.checkpointBaseline?.treeOid,
        serverId,
        workspaceId,
        cwd,
        baseRef,
        ignoreWhitespace,
      }),
    [
      baseRef,
      captureBaseTreeOid,
      compareSelection,
      cwd,
      ignoreWhitespace,
      serverId,
      status?.checkpointBaseline?.treeOid,
      workspaceId,
    ],
  );
  const reviewActions = useInlineReviewController({ reviewDraftKey });
  const reviewAttachment = useReviewAttachmentSnapshot({
    key: reviewDraftKey,
    diffFiles: files,
    cwd,
    mode: compareMode,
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

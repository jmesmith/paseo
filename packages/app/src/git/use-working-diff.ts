import { useCallback, useEffect, useMemo } from "react";
import {
  buildWorkspaceAttachmentScopeKey,
  useWorkspaceAttachmentsStore,
} from "@/attachments/workspace-attachments-store";
import {
  buildCompareSelectionScopeKey,
  buildReviewDraftKey,
  useInlineReviewController,
  useResolvedCompareSelection,
  useReviewAttachmentSnapshot,
  useSetDiffModeOverride,
} from "@/review";
import {
  deriveGitCompareSelection,
  buildCheckoutDiffCompare,
  resolveChangesCompareSelection,
  type ChangesCompareSelection,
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
  selectionScopeKey: string;
  serverId: string;
  workspaceId: string | null | undefined;
  cwd: string;
  baseRef: string | undefined;
  ignoreWhitespace: boolean;
}): string {
  const mode = input.compareSelection.kind;
  const captureId = resolveReviewCaptureId({
    selection: input.compareSelection,
    captureBaseTreeOid: input.captureBaseTreeOid,
    checkpointTreeOid: input.checkpointTreeOid,
  });
  return buildReviewDraftKey({
    serverId: input.serverId,
    workspaceId: input.workspaceId,
    cwd: input.cwd,
    mode,
    baseRef: input.baseRef,
    captureId,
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
        selectionScopeKey,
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
      selectionScopeKey,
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

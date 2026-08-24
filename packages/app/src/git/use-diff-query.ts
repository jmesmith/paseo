import { useMemo } from "react";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useReplicaQuery } from "@/data/query";
import { checkoutDiffPushRoute } from "@/data/push-router";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import type { ParsedDiffFile, SubscribeCheckoutDiffResponse } from "@getpaseo/protocol/messages";
import { checkoutDiffQueryKey } from "@/git/query-keys";

interface UseCheckoutDiffQueryOptions {
  serverId: string;
  cwd: string;
  mode: "uncommitted" | "base" | "checkpoint" | "turn";
  baseRef?: string;
  ignoreWhitespace?: boolean;
  agentId?: string;
  turnId?: string;
  enabled?: boolean;
  queryScope?: string;
}

type CheckoutDiffQueryPayload = Omit<SubscribeCheckoutDiffResponse["payload"], "subscriptionId">;

// Re-export the canonical protocol type so all consumers share one definition.
export type { ParsedDiffFile };
export type DiffHunk = ParsedDiffFile["hunks"][number];
export type DiffLine = DiffHunk["lines"][number];
export type HighlightToken = NonNullable<DiffLine["tokens"]>[number];

function normalizeCheckoutDiffCompare(compare: {
  mode: "uncommitted" | "base" | "checkpoint" | "turn";
  baseRef?: string;
  ignoreWhitespace?: boolean;
  agentId?: string;
  turnId?: string;
}): {
  mode: "uncommitted" | "base" | "checkpoint" | "turn";
  baseRef?: string;
  ignoreWhitespace?: boolean;
  agentId?: string;
  turnId?: string;
} {
  const ignoreWhitespace = compare.ignoreWhitespace === true ? true : undefined;
  if (compare.mode === "uncommitted" || compare.mode === "checkpoint") {
    return ignoreWhitespace ? { mode: compare.mode, ignoreWhitespace } : { mode: compare.mode };
  }
  if (compare.mode === "turn") {
    const agentId = compare.agentId?.trim();
    const turnId = compare.turnId?.trim();
    return {
      mode: "turn",
      ...(agentId ? { agentId } : {}),
      ...(turnId ? { turnId } : {}),
      ...(ignoreWhitespace ? { ignoreWhitespace } : {}),
    };
  }
  const trimmedBaseRef = compare.baseRef?.trim();
  return {
    mode: "base",
    ...(trimmedBaseRef ? { baseRef: trimmedBaseRef } : {}),
    ...(ignoreWhitespace ? { ignoreWhitespace } : {}),
  };
}

export function useCheckoutDiffQuery({
  serverId,
  cwd,
  mode,
  baseRef,
  ignoreWhitespace,
  agentId,
  turnId,
  enabled = true,
  queryScope,
}: UseCheckoutDiffQueryOptions) {
  const retainedPanelActive = useRetainedPanelActive();
  const queryEnabled = enabled && retainedPanelActive;
  const isConnected = useHostRuntimeIsConnected(serverId);
  const normalizedCompare = useMemo(
    () => normalizeCheckoutDiffCompare({ mode, baseRef, ignoreWhitespace, agentId, turnId }),
    [mode, baseRef, ignoreWhitespace, agentId, turnId],
  );
  const compareMode = normalizedCompare.mode;
  const compareBaseRef = normalizedCompare.baseRef;
  const compareIgnoreWhitespace = normalizedCompare.ignoreWhitespace;
  const compareAgentId = normalizedCompare.agentId;
  const compareTurnId = normalizedCompare.turnId;
  const queryKey = useMemo(() => {
    const comparisonKey = checkoutDiffQueryKey(
      serverId,
      cwd,
      compareMode,
      compareBaseRef,
      compareIgnoreWhitespace,
      compareAgentId,
      compareTurnId,
    );
    const normalizedScope = queryScope?.trim();
    return normalizedScope ? [...comparisonKey, "scope", normalizedScope] : comparisonKey;
  }, [
    serverId,
    cwd,
    compareMode,
    compareBaseRef,
    compareIgnoreWhitespace,
    compareAgentId,
    compareTurnId,
    queryScope,
  ]);
  const subscriptionId = useMemo(() => `checkoutDiff:${JSON.stringify(queryKey)}`, [queryKey]);
  const routeEnabled = Boolean(queryEnabled && isConnected && cwd);

  const query = useReplicaQuery<CheckoutDiffQueryPayload>({
    queryKey,
    enabled: routeEnabled,
    pushEvent: "checkout_diff_update",
    meta: checkoutDiffPushRoute({
      enabled: routeEnabled,
      serverId,
      subscriptionId,
      cwd,
      compare: {
        mode: compareMode,
        ...(compareBaseRef ? { baseRef: compareBaseRef } : {}),
        ...(compareIgnoreWhitespace ? { ignoreWhitespace: true } : {}),
        ...(compareAgentId ? { agentId: compareAgentId } : {}),
        ...(compareTurnId ? { turnId: compareTurnId } : {}),
      },
    }),
  });

  const payload = query.data ?? null;
  const payloadError = payload?.error ?? null;

  return {
    files: payload?.files ?? [],
    payloadError,
    diffTooLarge: payload?.diffTooLarge === true,
    turnState: payload?.turnState,
    isLoading: payload === null && queryEnabled && isConnected,
    isFetching: false,
    isError: Boolean(payloadError),
    error: null,
  };
}

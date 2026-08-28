import { useMemo } from "react";
import type { z } from "zod";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useReplicaQuery } from "@/data/query";
import { checkoutDiffPushRoute } from "@/data/push-router";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import {
  CheckoutDiffCompareSchema,
  type ParsedDiffFile,
  type SubscribeCheckoutDiffResponse,
} from "@getpaseo/protocol/messages";
import { checkoutDiffQueryKey } from "@/git/query-keys";

interface UseCheckoutDiffQueryCommonOptions {
  serverId: string;
  cwd: string;
  enabled?: boolean;
  queryScope?: string;
}

export type CheckoutDiffCompare = z.infer<typeof CheckoutDiffCompareSchema>;
type UseCheckoutDiffQueryOptions = UseCheckoutDiffQueryCommonOptions & {
  compare: CheckoutDiffCompare;
};

type CheckoutDiffQueryPayload = Omit<SubscribeCheckoutDiffResponse["payload"], "subscriptionId">;

// Re-export the canonical protocol type so all consumers share one definition.
export type { ParsedDiffFile };
export type DiffHunk = ParsedDiffFile["hunks"][number];
export type DiffLine = DiffHunk["lines"][number];
export type HighlightToken = NonNullable<DiffLine["tokens"]>[number];

function normalizeCheckoutDiffCompare(compare: CheckoutDiffCompare): CheckoutDiffCompare {
  const ignoreWhitespace = compare.ignoreWhitespace === true ? true : undefined;
  if (compare.mode === "uncommitted") {
    return ignoreWhitespace ? { mode: "uncommitted", ignoreWhitespace } : { mode: "uncommitted" };
  }
  if (compare.mode === "checkpoint") {
    return {
      mode: "checkpoint",
      ...(compare.treeOid ? { treeOid: compare.treeOid } : {}),
      ...(ignoreWhitespace ? { ignoreWhitespace } : {}),
    };
  }
  if (compare.mode === "turn") {
    const agentId = compare.agentId.trim();
    const turnId = compare.turnId?.trim();
    return {
      mode: "turn",
      agentId,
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
  compare,
  enabled = true,
  queryScope,
}: UseCheckoutDiffQueryOptions) {
  const retainedPanelActive = useRetainedPanelActive();
  const queryEnabled = enabled && retainedPanelActive;
  const isConnected = useHostRuntimeIsConnected(serverId);
  const normalizedCompare = useMemo(() => normalizeCheckoutDiffCompare(compare), [compare]);
  const compareMode = normalizedCompare.mode;
  const compareBaseRef =
    normalizedCompare.mode === "base" || normalizedCompare.mode === "uncommitted"
      ? normalizedCompare.baseRef
      : undefined;
  const compareIgnoreWhitespace = normalizedCompare.ignoreWhitespace;
  const compareAgentId = normalizedCompare.mode === "turn" ? normalizedCompare.agentId : undefined;
  const compareTurnId = normalizedCompare.mode === "turn" ? normalizedCompare.turnId : undefined;
  const compareCheckpointTreeOid =
    normalizedCompare.mode === "checkpoint" ? normalizedCompare.treeOid : undefined;
  const queryKey = useMemo(() => {
    const comparisonKey = checkoutDiffQueryKey(
      serverId,
      cwd,
      compareMode,
      compareBaseRef,
      compareIgnoreWhitespace,
      compareAgentId,
      compareTurnId,
      compareCheckpointTreeOid,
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
    compareCheckpointTreeOid,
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
      compare: normalizedCompare,
    }),
  });

  const payload = query.data ?? null;
  const payloadError = payload?.error ?? null;

  return {
    files: payload?.files ?? [],
    payloadError,
    diffTooLarge: payload?.diffTooLarge === true,
    baseTreeOid: payload?.baseTreeOid,
    turnState: payload?.turnState,
    isLoading: payload === null && queryEnabled && isConnected,
    isFetching: false,
    isError: Boolean(payloadError),
    error: null,
  };
}

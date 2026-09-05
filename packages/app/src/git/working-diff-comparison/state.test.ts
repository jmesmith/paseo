import { describe, expect, it } from "vitest";
import {
  expireWorkingDiffComparisonsInState,
  resetCheckpointComparisonsInState,
  resetUnsupportedCaptureComparisonsInState,
  resolveWorkingDiffComparisonFromState,
  selectWorkingDiffComparisonInState,
  type WorkingDiffComparisonState,
  workingDiffComparisonKey,
} from "./state";

const checkout = { serverId: "server-1", workspaceId: "workspace-1", cwd: "/repo" };

function emptyState(): WorkingDiffComparisonState {
  return { overrides: {} };
}

describe("working diff comparison", () => {
  it("scopes selection to the workspace checkout rather than a panel", () => {
    expect(workingDiffComparisonKey(checkout)).toBe(
      "working-diff:server=server-1:workspace=workspace-1",
    );
    expect(workingDiffComparisonKey({ ...checkout, workspaceId: "workspace-2" })).not.toBe(
      workingDiffComparisonKey(checkout),
    );
    expect(workingDiffComparisonKey({ ...checkout, workspaceId: null, cwd: "/repo/" })).toBe(
      "working-diff:server=server-1:cwd=%2Frepo",
    );
  });

  it("defaults from checkout dirtiness and honors a matching manual selection", () => {
    expect(
      resolveWorkingDiffComparisonFromState(emptyState(), { ...checkout, isDirty: true }),
    ).toEqual({ kind: "uncommitted" });
    expect(
      resolveWorkingDiffComparisonFromState(emptyState(), { ...checkout, isDirty: false }),
    ).toEqual({ kind: "base" });

    const selected = selectWorkingDiffComparisonInState(emptyState(), {
      ...checkout,
      selection: { kind: "base" },
      isDirty: true,
    });
    expect(resolveWorkingDiffComparisonFromState(selected, { ...checkout, isDirty: true })).toEqual(
      { kind: "base" },
    );
  });

  it("masks and expires stale selections for every workspace on the checkout", () => {
    let state = selectWorkingDiffComparisonInState(emptyState(), {
      ...checkout,
      selection: { kind: "base" },
      isDirty: true,
    });
    state = selectWorkingDiffComparisonInState(state, {
      ...checkout,
      workspaceId: "workspace-2",
      selection: { kind: "uncommitted" },
      isDirty: false,
    });
    state = selectWorkingDiffComparisonInState(state, {
      serverId: "server-2",
      workspaceId: "workspace-3",
      cwd: "/other",
      selection: { kind: "base" },
      isDirty: true,
    });

    expect(resolveWorkingDiffComparisonFromState(state, { ...checkout, isDirty: false })).toEqual({
      kind: "base",
    });
    const expired = expireWorkingDiffComparisonsInState(state, {
      serverId: checkout.serverId,
      cwd: checkout.cwd,
      isDirty: false,
    });
    expect(expired.overrides[workingDiffComparisonKey(checkout)]).toBeUndefined();
    expect(
      expired.overrides[workingDiffComparisonKey({ ...checkout, workspaceId: "workspace-2" })],
    ).toBeDefined();
    expect(
      expired.overrides[
        workingDiffComparisonKey({
          serverId: "server-2",
          workspaceId: "workspace-3",
          cwd: "/other",
        })
      ],
    ).toBeDefined();
  });

  it("keeps state identity when nothing expires", () => {
    const state = selectWorkingDiffComparisonInState(emptyState(), {
      ...checkout,
      selection: { kind: "base" },
      isDirty: true,
    });
    expect(
      expireWorkingDiffComparisonsInState(state, {
        serverId: checkout.serverId,
        cwd: checkout.cwd,
        isDirty: true,
      }),
    ).toBe(state);
  });

  it("keeps capture selections across dirty-state changes", () => {
    const state = selectWorkingDiffComparisonInState(emptyState(), {
      ...checkout,
      selection: { kind: "turn", agentId: "agent-1" },
      isDirty: false,
    });

    expect(resolveWorkingDiffComparisonFromState(state, { ...checkout, isDirty: true })).toEqual({
      kind: "turn",
      agentId: "agent-1",
    });
    expect(
      expireWorkingDiffComparisonsInState(state, {
        serverId: checkout.serverId,
        cwd: checkout.cwd,
        isDirty: true,
      }),
    ).toBe(state);
  });

  it("resets checkpoint selections for one checkout", () => {
    let state = selectWorkingDiffComparisonInState(emptyState(), {
      ...checkout,
      selection: { kind: "checkpoint" },
      isDirty: false,
    });
    state = selectWorkingDiffComparisonInState(state, {
      ...checkout,
      workspaceId: "workspace-2",
      selection: { kind: "checkpoint" },
      isDirty: false,
    });
    state = selectWorkingDiffComparisonInState(state, {
      serverId: "server-2",
      workspaceId: "workspace-3",
      cwd: "/other",
      selection: { kind: "checkpoint" },
      isDirty: false,
    });

    const reset = resetCheckpointComparisonsInState(state, {
      serverId: checkout.serverId,
      cwd: checkout.cwd,
    });
    expect(reset.overrides[workingDiffComparisonKey(checkout)]).toBeUndefined();
    expect(
      reset.overrides[workingDiffComparisonKey({ ...checkout, workspaceId: "workspace-2" })],
    ).toBeUndefined();
    expect(
      reset.overrides[
        workingDiffComparisonKey({
          serverId: "server-2",
          workspaceId: "workspace-3",
          cwd: "/other",
        })
      ],
    ).toBeDefined();
  });

  it("resets capture selections that the host does not support", () => {
    let state = selectWorkingDiffComparisonInState(emptyState(), {
      ...checkout,
      selection: { kind: "checkpoint" },
      isDirty: false,
    });
    state = selectWorkingDiffComparisonInState(state, {
      ...checkout,
      workspaceId: "workspace-2",
      selection: { kind: "turn", agentId: "agent-1" },
      isDirty: false,
    });

    const reset = resetUnsupportedCaptureComparisonsInState(state, {
      serverId: checkout.serverId,
      checkpointsAvailable: false,
      turnDiffsAvailable: true,
    });
    expect(reset.overrides[workingDiffComparisonKey(checkout)]).toBeUndefined();
    expect(
      reset.overrides[workingDiffComparisonKey({ ...checkout, workspaceId: "workspace-2" })],
    ).toBeDefined();
  });
});

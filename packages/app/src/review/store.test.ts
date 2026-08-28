import { describe, expect, it } from "vitest";
import type { StateStorage } from "zustand/middleware";
import type { ParsedDiffFile } from "@/git/use-diff-query";
import type { GitCompareMode } from "@/git/compare-mode";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";
import {
  buildReviewAttachmentSnapshot,
  buildCompareSelectionScopeKey,
  buildReviewDraftKey,
  selectDiffModeOverride,
} from "./store";
import {
  addCommentToState,
  clearReviewInState,
  deleteCommentFromState,
  type DiffModeOverride,
  expireStaleDiffModeOverridesInState,
  normalizePersistedState,
  resetCheckpointSelectionsInState,
  resetUnsupportedCaptureSelectionsInState,
  resolveCompareSelection,
  type ReviewDraftComment,
  type ReviewDraftStoreState,
  serializeReviewDraftState,
  SerializedReviewDraftStateSchema,
  setDiffModeOverrideInState,
  updateCommentInState,
} from "./state";

function emptyState(): ReviewDraftStoreState {
  return { drafts: {}, diffModeOverrides: {} };
}

function makeOverride(input: {
  mode: GitCompareMode;
  isDirtyAtSelection: boolean;
}): DiffModeOverride {
  return {
    serverId: "server-1",
    cwd: "/repo",
    selection: { kind: input.mode },
    isDirtyAtSelection: input.isDirtyAtSelection,
  };
}

function makeComment(overrides: Partial<ReviewDraftComment> = {}): ReviewDraftComment {
  return {
    id: "comment-1",
    filePath: "src/example.ts",
    side: "new",
    lineNumber: 41,
    body: "Please simplify this.",
    createdAt: "2026-04-21T00:00:00.000Z",
    updatedAt: "2026-04-21T00:00:00.000Z",
    ...overrides,
  };
}

function makeFile(): ParsedDiffFile {
  return {
    path: "src/example.ts",
    isNew: false,
    isDeleted: false,
    additions: 1,
    deletions: 1,
    status: "ok",
    hunks: [
      {
        oldStart: 40,
        oldCount: 4,
        newStart: 40,
        newCount: 4,
        lines: [
          { type: "header", content: "@@ -40,4 +40,4 @@" },
          { type: "context", content: "const before = true;" },
          { type: "remove", content: "const value = oldValue;" },
          { type: "add", content: "const value = newValue;" },
          { type: "context", content: "return value;" },
        ],
      },
    ],
  };
}

function createMemoryStorage(): StateStorage & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    getItem: async (key) => values.get(key) ?? null,
    setItem: async (key, value) => {
      values.set(key, value);
    },
    removeItem: async (key) => {
      values.delete(key);
    },
  };
}

describe("buildReviewDraftKey", () => {
  it("scopes by server, workspace-or-cwd, diff mode, base ref, and whitespace mode", () => {
    const base = buildReviewDraftKey({
      serverId: " local ",
      workspaceId: " workspace-1 ",
      cwd: "/repo",
      mode: "base",
      baseRef: " main ",
      ignoreWhitespace: false,
    });

    expect(base).toBe(
      "review:server=local:workspace=workspace-1:mode=base:base=main:ignoreWhitespace=false",
    );
    expect(
      buildReviewDraftKey({
        serverId: "local",
        workspaceId: "workspace-1",
        cwd: "/repo",
        mode: "base",
        baseRef: "main",
        ignoreWhitespace: true,
      }),
    ).not.toBe(base);
    expect(
      buildReviewDraftKey({
        serverId: "local",
        workspaceId: null,
        cwd: "/repo/",
        mode: "base",
        baseRef: "main",
        ignoreWhitespace: false,
      }),
    ).toBe("review:server=local:cwd=%2Frepo:mode=base:base=main:ignoreWhitespace=false");
  });

  it("scopes compare selections by server, workspace-or-cwd, and surface", () => {
    const scope = buildCompareSelectionScopeKey({
      serverId: "local",
      workspaceId: "workspace-1",
      cwd: "/repo",
      surface: "right-sidebar",
    });

    expect(scope).toBe(
      "compare-selection:server=local:workspace=workspace-1:surface=right-sidebar",
    );
    expect(
      buildCompareSelectionScopeKey({
        serverId: "local",
        workspaceId: null,
        cwd: "/repo/",
        surface: "right-sidebar",
      }),
    ).toBe("compare-selection:server=local:cwd=%2Frepo:surface=right-sidebar");
  });

  it("isolates capture drafts by snapshot", () => {
    const checkpoint = buildReviewDraftKey({
      serverId: "local",
      workspaceId: "workspace-1",
      cwd: "/repo",
      mode: "checkpoint",
      captureId: "tree-a",
      ignoreWhitespace: false,
    });

    expect(checkpoint).toBe(
      "review:server=local:workspace=workspace-1:mode=checkpoint:base=:ignoreWhitespace=false:capture=tree-a",
    );
    expect(
      buildReviewDraftKey({
        serverId: "local",
        workspaceId: "workspace-1",
        cwd: "/repo",
        mode: "checkpoint",
        captureId: "tree-b",
        ignoreWhitespace: false,
      }),
    ).not.toBe(checkpoint);
  });
});

describe("normalizePersistedState", () => {
  it("keeps v1 review comments for migration while dropping the legacy mode field", async () => {
    const backing = createMemoryStorage();
    const legacyState = {
      drafts: { "review:key": [makeComment()] },
      activeModesByScope: { "review:scope": "base" },
    };
    backing.values.set(
      "@paseo:review-draft-store",
      JSON.stringify({ state: legacyState, version: 1 }),
    );
    const storage = createValidatedPersistStorage(backing, SerializedReviewDraftStateSchema);

    const stored = await storage.getItem("@paseo:review-draft-store");
    const normalized = normalizePersistedState(stored?.state);

    expect(normalized.drafts["review:key"]).toEqual([makeComment()]);
    expect(normalized.diffModeOverrides).toEqual({});
    expect(backing.values.has("@paseo:review-draft-store")).toBe(true);
  });

  it("rejects the complete payload when any draft comment or field is invalid", () => {
    const normalized = normalizePersistedState({
      drafts: {
        "review:key": [
          {
            id: "comment-1",
            filePath: "src/example.ts",
            side: "new",
            lineNumber: 41,
            body: "Keep me.",
            createdAt: "2026-04-21T00:00:00.000Z",
            updatedAt: "2026-04-21T00:00:00.000Z",
          },
          { id: "bad", filePath: "src/example.ts" },
        ],
      },
      // Old persisted field — must be tolerated and ignored, not migrated.
      activeModesByScope: {
        "review:scope:base": "base",
        "review:scope:dirty": "uncommitted",
      },
    });

    expect(normalized.diffModeOverrides).toEqual({});
    expect(normalized.drafts).toEqual({});
  });

  it("returns empty state for null, non-object, or malformed inputs", () => {
    expect(normalizePersistedState(null)).toEqual({ drafts: {}, diffModeOverrides: {} });
    expect(normalizePersistedState("nope")).toEqual({ drafts: {}, diffModeOverrides: {} });
    expect(normalizePersistedState({ drafts: [] })).toEqual({
      drafts: {},
      diffModeOverrides: {},
    });
  });
});

describe("serializeReviewDraftState", () => {
  it("serialized output does not contain activeModesByScope or diffModeOverrides", () => {
    const state = setDiffModeOverrideInState(
      addCommentToState(emptyState(), { key: "review:key", comment: makeComment() }),
      {
        scopeKey: "review:scope",
        override: makeOverride({ mode: "uncommitted", isDirtyAtSelection: true }),
      },
    );

    const serialized = serializeReviewDraftState(state);

    expect(Object.keys(serialized)).toEqual(["drafts"]);
    expect("activeModesByScope" in serialized).toBe(false);
    expect("diffModeOverrides" in serialized).toBe(false);
    expect(serialized.drafts["review:key"]).toHaveLength(1);
  });
});

describe("diff mode override", () => {
  it("keeps the selected override reference stable across unrelated store updates", () => {
    const scopeKey = "compare-selection:scope";
    const state = setDiffModeOverrideInState(emptyState(), {
      scopeKey,
      override: {
        serverId: "server-1",
        cwd: "/repo",
        selection: { kind: "turn", agentId: "agent-1" },
      },
    });
    const first = selectDiffModeOverride(state, scopeKey);

    expect(selectDiffModeOverride(state, scopeKey)).toBe(first);
    const withUnrelatedDraft = addCommentToState(state, {
      key: "review:unrelated",
      comment: makeComment(),
    });
    expect(selectDiffModeOverride(withUnrelatedDraft, scopeKey)).toBe(first);
  });

  it("returns stable singleton selections when no override exists", () => {
    const dirty = { override: undefined, hasUncommittedChanges: true };
    const clean = { override: undefined, hasUncommittedChanges: false };

    expect(resolveCompareSelection(dirty)).toBe(resolveCompareSelection(dirty));
    expect(resolveCompareSelection(clean)).toBe(resolveCompareSelection(clean));
  });

  it("keeps Latest turn selected across whitespace and base-ref changes", () => {
    const selectionScope = buildCompareSelectionScopeKey({
      serverId: "server-1",
      workspaceId: "workspace-1",
      cwd: "/repo",
      surface: "right-sidebar",
    });
    const state = setDiffModeOverrideInState(emptyState(), {
      scopeKey: selectionScope,
      override: {
        serverId: "server-1",
        cwd: "/repo",
        selection: { kind: "turn", agentId: "agent-1" },
      },
    });
    const beforePreferences = selectDiffModeOverride(state, selectionScope);
    const afterPreferencesScope = buildCompareSelectionScopeKey({
      serverId: "server-1",
      workspaceId: "workspace-1",
      cwd: "/repo",
      surface: "right-sidebar",
    });

    expect(afterPreferencesScope).toBe(selectionScope);
    expect(selectDiffModeOverride(state, afterPreferencesScope)).toBe(beforePreferences);
    expect(
      buildReviewDraftKey({
        serverId: "server-1",
        workspaceId: "workspace-1",
        cwd: "/repo",
        mode: "base",
        baseRef: "release",
        ignoreWhitespace: true,
      }),
    ).not.toBe(
      buildReviewDraftKey({
        serverId: "server-1",
        workspaceId: "workspace-1",
        cwd: "/repo",
        mode: "base",
        baseRef: "main",
        ignoreWhitespace: false,
      }),
    );
    expect(
      resolveCompareSelection({ override: beforePreferences, hasUncommittedChanges: false }),
    ).toEqual({ kind: "turn", agentId: "agent-1" });
  });

  it("resolves to auto mode from the dirty state when no override exists", () => {
    expect(resolveCompareSelection({ override: undefined, hasUncommittedChanges: true })).toEqual({
      kind: "uncommitted",
    });
    expect(resolveCompareSelection({ override: undefined, hasUncommittedChanges: false })).toEqual({
      kind: "base",
    });
  });

  it("honors the override while isDirty matches the value at selection, across remounts", () => {
    const state = setDiffModeOverrideInState(emptyState(), {
      scopeKey: "review:scope",
      override: makeOverride({ mode: "base", isDirtyAtSelection: true }),
    });

    // Resolution is a plain store read, so it gives the same answer on every (re)mount.
    const override = state.diffModeOverrides["review:scope"];
    expect(resolveCompareSelection({ override, hasUncommittedChanges: true })).toEqual({
      kind: "base",
    });
  });

  it("masks a stale override before its expiry lands", () => {
    const state = setDiffModeOverrideInState(emptyState(), {
      scopeKey: "review:scope",
      override: makeOverride({ mode: "uncommitted", isDirtyAtSelection: true }),
    });

    const override = state.diffModeOverrides["review:scope"];
    expect(resolveCompareSelection({ override, hasUncommittedChanges: false })).toEqual({
      kind: "base",
    });
  });

  it("expires overrides for the checkout whose dirty state flipped, keeping the rest", () => {
    let state = setDiffModeOverrideInState(emptyState(), {
      scopeKey: "review:scope-a",
      override: makeOverride({ mode: "base", isDirtyAtSelection: true }),
    });
    state = setDiffModeOverrideInState(state, {
      scopeKey: "review:scope-b",
      override: makeOverride({ mode: "uncommitted", isDirtyAtSelection: false }),
    });
    state = setDiffModeOverrideInState(state, {
      scopeKey: "review:scope-other",
      override: {
        serverId: "server-2",
        cwd: "/other",
        selection: { kind: "base" },
        isDirtyAtSelection: true,
      },
    });

    const next = expireStaleDiffModeOverridesInState(state, {
      serverId: "server-1",
      cwd: "/repo",
      isDirty: false,
    });

    expect(next.diffModeOverrides["review:scope-a"]).toBeUndefined();
    expect(next.diffModeOverrides["review:scope-b"]).toBeDefined();
    expect(next.diffModeOverrides["review:scope-other"]).toBeDefined();
  });

  it("does not resurrect an expired override when the dirty state flips back", () => {
    let state = setDiffModeOverrideInState(emptyState(), {
      scopeKey: "review:scope",
      override: makeOverride({ mode: "base", isDirtyAtSelection: true }),
    });

    // The checkout goes clean (e.g. agent commits): the override expires at the boundary.
    state = expireStaleDiffModeOverridesInState(state, {
      serverId: "server-1",
      cwd: "/repo",
      isDirty: false,
    });
    // The checkout goes dirty again: nothing to expire, and nothing comes back.
    state = expireStaleDiffModeOverridesInState(state, {
      serverId: "server-1",
      cwd: "/repo",
      isDirty: true,
    });

    expect(state.diffModeOverrides["review:scope"]).toBeUndefined();
    expect(
      resolveCompareSelection({
        override: state.diffModeOverrides["review:scope"],
        hasUncommittedChanges: true,
      }),
    ).toEqual({ kind: "uncommitted" });
  });

  it("keeps capture selections when checkout dirtiness changes", () => {
    const scopeKey = "review:scope";
    const state = setDiffModeOverrideInState(emptyState(), {
      scopeKey,
      override: {
        serverId: "server-1",
        cwd: "/repo",
        selection: { kind: "turn", agentId: "agent-at-selection" },
      },
    });

    const next = expireStaleDiffModeOverridesInState(state, {
      serverId: "server-1",
      cwd: "/repo",
      isDirty: true,
    });

    expect(next).toBe(state);
    expect(
      resolveCompareSelection({
        override: next.diffModeOverrides[scopeKey],
        hasUncommittedChanges: true,
      }),
    ).toEqual({
      kind: "turn",
      agentId: "agent-at-selection",
    });
  });

  it("resets every unsupported capture selection for a server", () => {
    let state = setDiffModeOverrideInState(emptyState(), {
      scopeKey: "compare-selection:turn",
      override: {
        serverId: "server-1",
        cwd: "/repo",
        selection: { kind: "turn", agentId: "agent-1" },
      },
    });
    state = setDiffModeOverrideInState(state, {
      scopeKey: "compare-selection:checkpoint",
      override: {
        serverId: "server-1",
        cwd: "/repo",
        selection: { kind: "checkpoint" },
      },
    });
    state = setDiffModeOverrideInState(state, {
      scopeKey: "compare-selection:other-server",
      override: {
        serverId: "server-2",
        cwd: "/repo",
        selection: { kind: "turn", agentId: "agent-2" },
      },
    });

    const next = resetUnsupportedCaptureSelectionsInState(state, {
      serverId: "server-1",
      checkpointsAvailable: true,
      turnDiffsAvailable: false,
    });

    expect(next.diffModeOverrides["compare-selection:turn"]).toBeUndefined();
    expect(next.diffModeOverrides["compare-selection:checkpoint"]).toBeDefined();
    expect(next.diffModeOverrides["compare-selection:other-server"]).toBeDefined();
  });

  it("resets every checkpoint selection for one checkout", () => {
    let state = emptyState();
    for (const scopeKey of ["compare-selection:left", "compare-selection:right"]) {
      state = setDiffModeOverrideInState(state, {
        scopeKey,
        override: {
          serverId: "server-1",
          cwd: "/repo",
          selection: { kind: "checkpoint" },
        },
      });
    }
    state = setDiffModeOverrideInState(state, {
      scopeKey: "compare-selection:other-checkout",
      override: {
        serverId: "server-1",
        cwd: "/other",
        selection: { kind: "checkpoint" },
      },
    });

    const next = resetCheckpointSelectionsInState(state, {
      serverId: "server-1",
      cwd: "/repo",
    });

    expect(next.diffModeOverrides["compare-selection:left"]).toBeUndefined();
    expect(next.diffModeOverrides["compare-selection:right"]).toBeUndefined();
    expect(next.diffModeOverrides["compare-selection:other-checkout"]).toBeDefined();
  });

  it("keeps state identity when no override is stale", () => {
    const state = setDiffModeOverrideInState(emptyState(), {
      scopeKey: "review:scope",
      override: makeOverride({ mode: "base", isDirtyAtSelection: true }),
    });

    expect(
      expireStaleDiffModeOverridesInState(state, {
        serverId: "server-1",
        cwd: "/repo",
        isDirty: true,
      }),
    ).toBe(state);
    expect(
      expireStaleDiffModeOverridesInState(emptyState(), {
        serverId: "server-1",
        cwd: "/repo",
        isDirty: false,
      }),
    ).toEqual(emptyState());
  });
});

describe("review draft reducers", () => {
  it("adds, updates, and deletes draft comments by key", () => {
    let state = emptyState();
    const comment = makeComment();

    state = addCommentToState(state, { key: "review:key", comment });
    expect(state.drafts["review:key"]).toEqual([comment]);

    state = updateCommentInState(state, {
      key: "review:key",
      id: comment.id,
      updates: { body: "Please simplify this condition." },
      updatedAt: "2026-04-21T00:01:00.000Z",
    });
    expect(state.drafts["review:key"]?.[0]).toEqual({
      ...comment,
      body: "Please simplify this condition.",
      updatedAt: "2026-04-21T00:01:00.000Z",
    });

    state = deleteCommentFromState(state, { key: "review:key", id: comment.id });
    expect(state.drafts["review:key"]).toEqual([]);
  });

  it("keeps state identity on no-op updates, deletes, and clears", () => {
    const state = addCommentToState(emptyState(), {
      key: "review:key",
      comment: makeComment(),
    });

    expect(
      updateCommentInState(state, {
        key: "review:key",
        id: "missing",
        updates: { body: "x" },
        updatedAt: "2026-04-21T00:01:00.000Z",
      }),
    ).toBe(state);
    expect(deleteCommentFromState(state, { key: "review:key", id: "missing" })).toBe(state);
    expect(clearReviewInState(state, { key: "other-key" })).toBe(state);
  });
});

describe("buildReviewAttachmentSnapshot", () => {
  it("builds a bounded workspace review attachment and skips missing targets", () => {
    const snapshot = buildReviewAttachmentSnapshot({
      reviewDraftKey: "review:key",
      cwd: "/repo",
      mode: "base",
      baseRef: "main",
      comments: [
        {
          id: "comment-1",
          filePath: "src/example.ts",
          side: "new",
          lineNumber: 41,
          body: "Please simplify this.",
          createdAt: "2026-04-21T00:00:00.000Z",
          updatedAt: "2026-04-21T00:00:00.000Z",
        },
        {
          id: "comment-2",
          filePath: "src/missing.ts",
          side: "new",
          lineNumber: 99,
          body: "This target is stale.",
          createdAt: "2026-04-21T00:00:00.000Z",
          updatedAt: "2026-04-21T00:00:00.000Z",
        },
      ],
      diffFiles: [makeFile()],
    });

    expect(snapshot).toEqual({
      kind: "review",
      reviewDraftKey: "review:key",
      commentCount: 1,
      attachment: {
        type: "review",
        mimeType: "application/paseo-review",
        cwd: "/repo",
        mode: "base",
        baseRef: "main",
        comments: [
          {
            filePath: "src/example.ts",
            side: "new",
            lineNumber: 41,
            body: "Please simplify this.",
            context: {
              hunkHeader: "@@ -40,4 +40,4 @@",
              targetLine: {
                oldLineNumber: null,
                newLineNumber: 41,
                type: "add",
                content: "const value = newValue;",
              },
              lines: [
                {
                  oldLineNumber: 40,
                  newLineNumber: 40,
                  type: "context",
                  content: "const before = true;",
                },
                {
                  oldLineNumber: 41,
                  newLineNumber: null,
                  type: "remove",
                  content: "const value = oldValue;",
                },
                {
                  oldLineNumber: null,
                  newLineNumber: 41,
                  type: "add",
                  content: "const value = newValue;",
                },
                {
                  oldLineNumber: 42,
                  newLineNumber: 42,
                  type: "context",
                  content: "return value;",
                },
              ],
            },
          },
        ],
      },
    });
  });

  it("labels latest-turn reviews while retaining the legacy wire mode", () => {
    const snapshot = buildReviewAttachmentSnapshot({
      reviewDraftKey: "review:turn",
      cwd: "/repo",
      mode: "turn",
      comments: [makeComment()],
      diffFiles: [makeFile()],
    });

    expect(snapshot?.attachment).toMatchObject({
      mode: "uncommitted",
      compareMode: "turn",
    });
  });
});

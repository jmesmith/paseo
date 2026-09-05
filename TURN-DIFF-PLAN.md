# Turn diffs design plan v3

Changes has two interval compare modes:

- **Since baseline** compares a user-set baseline with the current worktree.
- **Latest turn** compares the start and end of one agent's latest foreground turn.

These modes report changes observed during an interval. They do not attribute every change to the
agent.

## Captures and refs

A capture writes the worktree, including untracked non-ignored files, to a Git tree without changing
the real index, worktree, HEAD, or stash.

Use one alternate capture index for each `(gitCommonDir, worktreeRoot)` identity under
`$PASEO_HOME/turn-diffs/indexes/`. Seed it once by copying the worktree's real Git index. If the
repository uses split index or has a `sharedindex.*` file, seed with `read-tree --empty` followed by
`read-tree HEAD`. An unborn repository uses the empty seed. Run `add -A` before `write-tree`, which
also restages a copied unmerged index from worktree content.

Reuse the capture index across HEAD changes. Reseed only after an ignore input changes or a capture
fails. Ignore inputs are `.gitignore` files, `.git/info/exclude`, and the file named by
`core.excludesFile`. The index stays outside the worktree so `add -A` cannot stage it.

Serialize captures per worktree. Matching live refreshes share one in-flight now-capture. A start
capture has precedence over pending now-captures. Start capture uses high Git priority and has a
five-second end-to-end deadline. Failure records distinguish `timeout_queued`, `timeout_running`,
and `git_error`; the prompt still runs.

Pin durable captures under `refs/paseo/{serverId}/` in the Git common directory:

- `turns/{agentId}/{turnRecordId}/start`
- `turns/{agentId}/{turnRecordId}/end`
- `baselines/{captureId}`

Validate `serverId` as one Git ref component before constructing any name. Write a ref before its
JSON record. Bootstrap prunes refs in this server's namespace that no record references and marks a
record `captureFailed` when a required ref is missing. It reconciles baseline refs against baseline
records by the same rule. Retention and agent hard delete remove both turn refs with the record.

## Diff pipeline

Every turn or baseline diff uses the existing `getCheckoutDiff` tree-to-tree path:

- baseline: baseline tree to an ephemeral now tree;
- active turn: start tree to an ephemeral now tree;
- terminal turn: start tree to end tree.

Pass `baseRef`, `targetRef`, `includeUntracked: false`, and the current `ignoreWhitespace` value.
Captured trees already contain untracked non-ignored files. Do not materialize a captured index for
diffing, pass `GIT_INDEX_FILE` into `checkout-git.ts`, or store rendered `ParsedDiffFile[]` results.

The existing checkout-diff subscription keeps ownership of watches, debounce, fingerprint dedup,
force refresh, and reconnect. The session layer resolves `latest` again on every refresh. The diff
manager target key is `(cwd, mode, startTreeOid, targetTreeOid-or-now, ignoreWhitespace)`. Never use
the ephemeral now-tree OID as the live target identity.

## Turn lifecycle

Allocate `turnRecordId` before the start capture. Await the start capture before calling the
provider's `startTurn()` so early provider edits cannot enter the start tree. During that bounded
capture window the foreground run already owns the agent, so steer and replacement follow the
normal busy-run policy even though the provider turn has not started.

Bind the provider turn id after `startTurn()` returns. Steers remain in the same foreground record.
Autonomous and out-of-band work are not captured.

Completed, failed, and canceled turns enqueue an asynchronous end capture bound to the snapshotted
record id. The terminal path does not await Git. Closure, daemon restart, and cancellation of a
still-pending provider turn use `abandoned`. A rejected provider start discards the prepared record
and ref.

Keep terminal records for 30 days, capped at 20 per agent. Agent and workspace archive keep them for
History. Agent hard delete and retention remove them.

## Manual baseline

Each worktree has one baseline record. Replacement order is:

1. pin the new ref;
2. replace the JSON record;
3. release the old ref.

Bootstrap removes a new ref left before step 2 and releases an old ref left after step 2. No journal
or baseline history exists.

Replacement, explicit clear, and bootstrap reconciliation release baseline refs. Clear removes the
record before releasing the ref so bootstrap can finish cleanup after a crash. Agent/workspace
archive and agent hard delete do not clear a baseline because the baseline belongs to the worktree.

Set baseline and Clear baseline expose pending, success, and failure in Changes. Failure stays
scoped to its action, clears when compare mode changes, and can be dismissed. Retry starts the same
action again. Clearing the selected baseline returns Changes to the git mode derived from current
dirty state.

## Client selection

Each Changes surface stores one in-memory `ChangesCompareSelection` in the review store:

```ts
type ChangesCompareSelection =
  | { kind: "uncommitted" }
  | { kind: "base" }
  | { kind: "checkpoint" }
  | { kind: "turn"; agentId: string; turnId?: string };
```

Key the selection by server, workspace id (cwd only for old payloads without a workspace id), and
surface identity. Base ref and whitespace preferences do not change the selection key.

Dirty-state expiry applies only to `uncommitted` and `base`. When a reconnect removes a capture
feature flag, the client drops the unsupported subscription before sending it and the app resets
the selection once to the git mode derived from current dirty state. Delete the capture-selection
overlay store.

Latest turn binds when selected to the active agent tab in the focused work pane. A browser, file,
or terminal tab with a background agent tab does not qualify. The bound agent id does not change
when focus later changes.

The directory-backed query key includes the workspace-owned selector:

```text
[checkoutDiff, serverId, cwd, mode, baseRef, ignoreWhitespace, agentId, turnId-or-latest, checkpointTreeOid]
```

Review drafts, review attachments, and discard actions remain available only for `uncommitted` and
`base`.

## Wire inventory

The protocol contains:

- optional feature flags `checkoutCheckpoints`, `turnDiffs`, and `turnDiffHistory`, each tagged with
  the same removal date, 2027-02-24;
- `subscribe_checkout_diff_request.compare` modes `uncommitted`, `base`, `checkpoint`, and `turn`,
  with optional `baseRef` on `uncommitted` and `base`, optional `treeOid` on `checkpoint`, required
  `agentId` on `turn`, optional `turnId` on `turn`, and optional `ignoreWhitespace` on every mode. A
  supplied checkpoint tree is honored after Git verifies it exists; omission resolves the current
  baseline;
- optional `baseTreeOid` on checkout diff subscription responses and updates, which echoes the
  resolved left-side tree for `checkpoint` and `turn` comparisons;
- optional open-string `turnState` on checkout diff subscription responses and updates;
- optional `checkpointBaseline: { treeOid, capturedAt }` on checkout status responses and updates;
- `checkout.checkpoint.create.request/response`;
- `checkout.checkpoint.clear.request/response`;
- `agent.turns.list.request/response`, whose records carry `turnRecordId`, nullable provider
  `turnId`, timestamps, open-string `outcome`, nullable open-string `captureFailureReason`, and
  `hasDiff`.

`DaemonClient.getCheckoutDiff()` returns `turnState`. `DaemonClient.listAgentTurns()` wraps the
turn-list RPC, and `DaemonClient.clearCheckoutCheckpoint()` wraps baseline clear. New capture modes
and RPCs stay gated by their feature flags.

## Branch ownership map

This map names the files that own the feature. It is not an exhaustive inventory of changed tests,
docs, generated files, or integration wiring.

Server ownership lives in:

- `packages/server/src/server/turn-diff/capture.ts`
- `packages/server/src/server/turn-diff/store.ts`
- `packages/server/src/server/turn-diff/lifecycle.ts`
- `packages/server/src/server/turn-diff/baseline.ts`
- `packages/server/src/server/agent/agent-manager.ts`
- `packages/server/src/server/session/checkout/checkout-session.ts`
- `packages/server/src/server/checkout-diff-manager.ts`
- `packages/server/src/server/workspace-git-service.ts`
- `packages/server/src/utils/checkout-git.ts`
- `packages/server/src/utils/run-git-command.ts`

Wire and client ownership lives in:

- `packages/protocol/src/messages.ts`
- `packages/client/src/daemon-client.ts`
- `packages/app/src/review/{state,store}.ts`
- `packages/app/src/git/{compare-mode,use-working-diff,use-diff-query,query-keys}.ts`
- `packages/app/src/git/diff-pane.tsx`
- `packages/app/src/git/actions-store.ts`
- `packages/app/src/stores/workspace-layout-actions.ts`
- `packages/app/src/i18n/resources/*.ts`

The branch contains no result store, journal, frozen-result fields, `withCaptureIndex`,
capture-related `GIT_INDEX_FILE` diff plumbing, or compare-selection overlay store.

## Repository side effects

Each capture writes new or changed content to the user's Git object database. Live refreshes can
write a new blob on every refresh. Start, end, and baseline refs pin their trees, including
untracked non-ignored content. Retention and agent hard delete release turn refs. Replacement,
explicit clear, and bootstrap reconciliation release baseline refs; archive and hard delete do not.
Released objects remain until Git prunes them. Paseo does not run garbage collection.

Paseo refs are visible to ref listing, `git bundle --all`, and mirror pushes. Normal branch pushes
do not include them.

## Verification

Run each changed Vitest file by itself with `--bail=1` and redirected output. Do not run Playwright
locally; keep the changed spec compiling through typecheck. Run typecheck and lint after each topic,
format before every commit, and finish with the daemon turn-diff end-to-end file plus protocol wire
compatibility file.

Measure warmed `add -A` plus `write-tree` on a `/tmp` clone of this checkout. Warm p95 must be at or
below 100 ms. Remove the scratch clone after measurement.

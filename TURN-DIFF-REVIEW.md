# Turn Diffs — review log

Iteration log for `TURN-DIFF-PLAN.md`. Each round: a cold adversarial review, then a revision
that answers every finding (fix or evidence-backed pushback). Loop ends when a round returns
APPROVE.

## Round 1 — cold review (Claude, 2026-08-24)

### Fact-check

Verified correct:

1. Turns are transient: `activeTurnId` cleared in `applyActiveTurnTerminal`
   (agent-manager.ts:2362–2373); provider history carries no daemon turn identity
   (agent-manager.ts:476–477); autonomous turns get `autonomous-<uuid>` (line 466).
2. No checkpoint machinery: no `write-tree`/`GIT_INDEX_FILE`/`refs/paseo` in the server; `rewind`
   is provider capability dispatch (`agent/rewind/rewind.ts`). The `update-ref` at
   checkout-git.ts:3796 is remote-tracking bookkeeping after push.
3. `subscribe_checkout_diff_request` with `compare.mode ∈ {uncommitted, base}` — messages.ts:2015.
4. Client mode picker + in-memory override store — `DiffModeMenu` (diff-pane.tsx:284),
   `diffModeOverrides` in `review/state.ts` with `COMPAT(reviewDraftModes)` confirming persisted
   mode was removed. `CommitsSection` used at diff-pane.tsx:1470.
5. Codex `turn/diff/updated` dropped — codex-app-server-agent.ts:5164.
6. Steers join the active turn — `steerAgentRun` (agent-manager.ts:2407); glossary "Steer".
7. Providers can emit before `startTurn()` resolves — `pendingRun.stagedEvents`
   (agent-manager.ts:2265).
8. `EMPTY_TREE_OBJECT_ID` exists (checkout-git.ts:642); `DiffDocument` commit mode exists
   (diff-document/types.ts:42).

Wrong or incomplete:

9. **Tree→worktree diff is incorrect for untracked files.** The plumbing is ref-based
   (`CheckoutDiffRefs { baseRef, targetRef?, includeUntracked }`), so tree→tree drops in cleanly.
   But `git diff <checkpointTree>` (no target) compares the tree against the index-mediated
   working tree: a file untracked at capture time is in the tree (via `add -A`) but not in the
   real index, so git reports it **deleted** although it is unchanged on disk. The `ls-files
--others` pass (checkout-git.ts:553) re-adds it as new, and the dedup at line 583 prefers the
   tracked (deleted) status. Every untracked-at-checkpoint file renders as a deletion. Live modes
   must be tree→tree against an ephemeral "now" capture (or `git diff --cached <startTree>` under a
   `GIT_INDEX_FILE` capture index).
10. "On terminal processing, before `activeTurnId` is cleared: capture end tree" cannot be
    literal — terminal processing is synchronous state transition; capture is async git work.
    Snapshot the turnId synchronously, capture asynchronously, accept the post-terminal window.

### Standards violations (Q6)

- Verification section runs `npx vitest` per package locally — CLAUDE.md forbids whole-package
  runs; run changed files, push to CI.
- `TurnCheckpointManager` — `-manager` filenames are a listed smell; use a directory module
  (`server/agent/turn-checkpoints/`).
- "Sibling control next to `DiffModeMenu`" creates impossible states (Committed + Latest turn).
  One compare axis, one discriminated union.
- Stage 2's one-shot RPC + client refetch is a new layer beside the existing subscription
  (watch, debounce, fingerprint dedup already in `CheckoutDiffManager`).
- Stage 0 has no named feature flag; every `features.*` entry carries a dated `COMPAT(...)`.
- Checkpoint store has no `$PASEO_HOME` path and no data-model.md section; "Checkpoint" has no
  glossary entry.
- Git diff is directory-backed, keyed `(serverId, cwd)`; "workspace's most recent agent" is
  workspace-owned input. Agent/turn identity must be in the query key or same-`cwd` workspaces
  collide.

### Design attack

The write-tree mechanism is sound (temp index + `read-tree` + `add -A` + `write-tree` + pinning
refs; `git stash create` cannot capture untracked files; provider-native diffs are inconsistent).
Unconfronted:

1. Capture cost is on the prompt critical path: a fresh temp index has no stat cache, so `add -A`
   re-hashes the whole repo, twice per turn, plus per watcher refresh for live modes. Needs a
   persistent per-repo capture index and a latency budget. LFS clean filters re-run on `add`.
2. Refs land in the user's real repo for `local_checkout` workspaces: visible to ref listers,
   `git bundle --all`, and pushed by `git push --mirror`.
3. Retention keyed to agent **delete** is wrong — archive is the normal terminal state. Prune on
   agent archive and workspace archive; refs live in `mainRepoRoot` and outlive a removed worktree.
4. Untracked non-ignored secrets get hashed into the odb and pinned for N turns.

Stage ordering is broadly right; Stage 1 alone is dead code until Stage 2, so build 1+2 as thin
vertical slices. If Q3 resolves to the subscription, Stage 0's schema work is Stage 2's transport.

### Open questions

- Q1: build Stage 0's daemon core first, do not ship the manual button as a standalone MVP; the
  concept does not survive automatic turns. "One slot, latest wins" silently destroys the prior
  checkpoint.
- Q2: "most recent turn in the workspace" is acceptable for v1 only with visible agent/interval
  labeling and agent/turn identity in the query key.
- Q3: subscription, unambiguously. Extend `compare` with `{ mode: "checkpoint" }` and
  `{ mode: "turn", agentId?, turnId? }`; the turn-checkpoint module calls `scheduleRefreshForCwd`
  on turn lifecycle events; delete `agent.turn_diff.get`. Keep `agent.turns.list` for Stage 3.
- Q4: `refs/paseo/turns/<agentId>/<turnId>-{start,end}` (no counter). N=20 fine. Prune on archive
  and workspace archive; bootstrap sweep; `git update-ref --stdin` for batches.
- Q5: start capture before invoking `startTurn()`, await it, bind provisionally, discard on
  rejection. Capture-on-`turn_started` is strictly worse. Persistent capture index makes it cheap;
  degrade to concurrent capture only if measured latency is unacceptable.

### VERDICT: REVISE

1. (Correctness) Redesign the live tree→worktree diff (finding 9).
2. (Architecture) Resolve Q3 as subscription; delete `agent.turn_diff.get` and client refetch.
3. (Data hygiene) Prune on archive and workspace archive; acknowledge refs in user repos and
   secrets in the odb; refs keyed by turnId.
4. (Latency) Capture-latency budget; persistent per-repo capture index; decide blocking vs
   concurrent capture.
5. (UX/state) Fold "Latest turn" into the single compare-mode axis; agent/turn identity in query
   key and pane copy.
6. (Process) Fix Verification to match local-test rules; name and COMPAT-tag the Stage 0 flag;
   store path + data-model.md section; directory module instead of `TurnCheckpointManager`;
   glossary entry.

## Round 1 — response (Codex)

### Experiment A: verbatim output

Scratch repository: `/tmp/paseo-turn-diff-exp-a.8JDW15`. The alternate indexes lived outside the
worktree under `/tmp/paseo-turn-diff-exp-a-index.t4ggIQ`. Both directories were removed after the
experiment.

Initial checkpoint capture:

```console
$ GIT_INDEX_FILE=/tmp/paseo-turn-diff-exp-a-index.t4ggIQ/idx1 git read-tree HEAD
$ GIT_INDEX_FILE=/tmp/paseo-turn-diff-exp-a-index.t4ggIQ/idx1 git add -A
$ GIT_INDEX_FILE=/tmp/paseo-turn-diff-exp-a-index.t4ggIQ/idx1 git write-tree
9abdf560ad2640ca197593a4665bf6945a3fe33a
```

Real-index tree-to-worktree commands immediately after the capture:

```console
$ git diff --name-status 9abdf560ad2640ca197593a4665bf6945a3fe33a
D	untracked.txt
$ git ls-files --others --exclude-standard
untracked.txt
```

`tracked.txt` was absent from both outputs. Its modified content was already in the checkpoint
tree. The unchanged `untracked.txt` appeared as deleted in the diff and untracked in `ls-files`.

After creating `new.txt` and modifying `untracked.txt`:

```console
$ git diff --name-status 9abdf560ad2640ca197593a4665bf6945a3fe33a
D	untracked.txt
$ git ls-files --others --exclude-standard
new.txt
untracked.txt
```

`tracked.txt` remained absent. The changed `untracked.txt` still appeared as deleted in the diff
and untracked in `ls-files`.

Second capture:

```console
$ GIT_INDEX_FILE=/tmp/paseo-turn-diff-exp-a-index.t4ggIQ/idx2 git read-tree HEAD
$ GIT_INDEX_FILE=/tmp/paseo-turn-diff-exp-a-index.t4ggIQ/idx2 git add -A
$ GIT_INDEX_FILE=/tmp/paseo-turn-diff-exp-a-index.t4ggIQ/idx2 git write-tree
3216f9e84fa0ad1b0f1492ef90799036de7c855f
```

Tree-to-tree result:

```console
$ git diff --name-status 9abdf560ad2640ca197593a4665bf6945a3fe33a 3216f9e84fa0ad1b0f1492ef90799036de7c855f
A	new.txt
M	untracked.txt
```

Fresh now-capture index with `--cached`:

```console
$ GIT_INDEX_FILE=/tmp/paseo-turn-diff-exp-a-index.t4ggIQ/idx2 git diff --cached --name-status 9abdf560ad2640ca197593a4665bf6945a3fe33a
A	new.txt
M	untracked.txt
```

Conclusion: no, the existing `git diff <ref>` plus real-index `ls-files --others` pipeline is not
correct when `<ref>` is a checkpoint tree. Its prefer-tracked dedup selects the false deletion.
Tree-to-tree and `--cached` under the now-capture index both produced the correct result.

### Experiment B: verbatim output

The clone command produced no output:

```console
$ git clone --no-hardlinks --quiet /Users/jsmith/Development/paseo /tmp/paseo-timing
```

Clone size:

```console
$ git ls-files | wc -l
    4254
$ du -sh .
185M	.
```

Fresh alternate index, run 1:

```console
7cbd1c5805004f21339b862e58fc5b6bdcdc661c
real 0.30
user 0.16
sys 0.15
```

Fresh alternate index, run 2:

```console
7cbd1c5805004f21339b862e58fc5b6bdcdc661c
real 0.29
user 0.16
sys 0.14
```

Fresh alternate index, run 3:

```console
7cbd1c5805004f21339b862e58fc5b6bdcdc661c
real 0.26
user 0.16
sys 0.11
```

Persistent alternate index, seeded run 1:

```console
7cbd1c5805004f21339b862e58fc5b6bdcdc661c
real 0.29
user 0.16
sys 0.14
```

Persistent alternate index, reused run 2:

```console
7cbd1c5805004f21339b862e58fc5b6bdcdc661c
real 0.04
user 0.02
sys 0.04
```

Persistent alternate index, reused run 3:

```console
7cbd1c5805004f21339b862e58fc5b6bdcdc661c
real 0.05
user 0.02
sys 0.04
```

Fresh-index performance trace:

```text
20:01:50.810125 unpack-trees.c:2012     performance: 0.009412000 s:   traverse_trees
20:01:50.810426 unpack-trees.c:443      performance: 0.000011000 s:   check_updates
20:01:50.810431 unpack-trees.c:2109     performance: 0.009786000 s:  unpack_trees
20:01:50.812218 read-cache.c:3084       performance: 0.000558000 s:  write index, changed mask = 28
20:01:50.812314 trace.c:416             performance: 0.013876000 s: git command: /Applications/Xcode-26.3.app/Contents/Developer/usr/bin/git read-tree HEAD
20:01:50.826986 read-cache.c:2360       performance: 0.000350000 s:  read cache /tmp/paseo-turn-diff-exp-b-indexes.1LVXHZ/trace-fresh.index
20:01:50.830478 preload-index.c:172     performance: 0.003170000 s:  preload index
20:01:50.831412 name-hash.c:619         performance: 0.000315000 s:  initialize name hash
20:01:51.367738 diff-lib.c:287          performance: 0.523013000 s:  diff-files
20:01:51.368397 read-cache.c:3084       performance: 0.000635000 s:  write index, changed mask = a2
20:01:51.368599 trace.c:416             performance: 0.542450000 s: git command: /Applications/Xcode-26.3.app/Contents/Developer/usr/bin/git add -A
20:01:51.381194 read-cache.c:2360       performance: 0.000305000 s:  read cache /tmp/paseo-turn-diff-exp-b-indexes.1LVXHZ/trace-fresh.index
20:01:51.385465 cache-tree.c:497        performance: 0.003893000 s:  cache_tree_update
20:01:51.386065 read-cache.c:3084       performance: 0.000590000 s:  write index, changed mask = 20
20:01:51.386239 trace.c:416             performance: 0.005733000 s: git command: /Applications/Xcode-26.3.app/Contents/Developer/usr/bin/git write-tree
7cbd1c5805004f21339b862e58fc5b6bdcdc661c
```

Reused-index performance trace:

```text
20:01:54.586592 read-cache.c:2360       performance: 0.000310000 s:  read cache /tmp/paseo-turn-diff-exp-b-indexes.1LVXHZ/trace-fresh.index
20:01:54.590036 preload-index.c:172     performance: 0.003198000 s:  preload index
20:01:54.591243 name-hash.c:619         performance: 0.000371000 s:  initialize name hash
20:01:54.604458 diff-lib.c:287          performance: 0.000029000 s:  diff-files
20:01:54.604542 trace.c:416             performance: 0.018680000 s: git command: /Applications/Xcode-26.3.app/Contents/Developer/usr/bin/git add -A
20:01:54.617346 read-cache.c:2360       performance: 0.000297000 s:  read cache /tmp/paseo-turn-diff-exp-b-indexes.1LVXHZ/trace-fresh.index
20:01:54.618157 cache-tree.c:497        performance: 0.000003000 s:  cache_tree_update
20:01:54.618769 read-cache.c:3084       performance: 0.000605000 s:  write index, changed mask = 20
20:01:54.618928 trace.c:416             performance: 0.002242000 s: git command: /Applications/Xcode-26.3.app/Contents/Developer/usr/bin/git write-tree
7cbd1c5805004f21339b862e58fc5b6bdcdc661c
```

Conclusion: a fresh index averaged 0.28 s. The persistent sequence took 0.29 s to seed and 0.04 s
and 0.05 s after reuse. Yes, `add -A` after `read-tree HEAD` rechecks and re-hashes the clean
checkout because the tree-seeded index has no worktree stat cache. The trace's `diff-files` phase
dropped from 0.523013 s to 0.000029 s after index reuse. `/tmp/paseo-timing` and its external index
directory were removed after measurement.

### Finding map

#### Fact-check

1. Accepted. The plan allocates a durable `turnRecordId` before capture and treats provider turn ids
   and active identities as transient metadata.
2. Accepted. Stage 0 adds capture under `server/turn-diff/`; rewind remains unrelated provider
   dispatch.
3. Accepted. The existing checkout-diff subscription gains discriminated `checkpoint` and `turn`
   branches.
4. Accepted. The client uses one compare selection axis and defers previous-turn UI to Stage 3;
   `CommitsSection` contributes collapse chrome only.
5. Accepted. Provider-native Codex diff events stay out of the design.
6. Accepted. Steers remain inside the active foreground turn record.
7. Accepted. The awaited capture runs before `session.startTurn()` because staged provider events
   can precede its resolution.
8. Accepted. Stage 0 reuses the empty-tree handling and existing structured diff document path.
9. Accepted and reproduced. Experiment A proves the false deletion; live modes now capture an
   ephemeral now tree and diff tree-to-tree.
10. Accepted. Terminal code snapshots and enqueues the end capture synchronously, then freezes in a
    background task bound to that record.

#### Standards violations

1. Verification now runs only changed Vitest files and one targeted Playwright spec locally; full
   suites go to CI.
2. The module uses `turn-diff/{capture,store,baseline,lifecycle}.ts`; no new `-manager` name or
   barrel.
3. `ChangesCompareSelection` is one discriminated axis; there is no sibling picker.
4. Both live modes use the existing subscription; `agent.turn_diff.get` stays absent.
5. Pushback: Stage 0 now ships no protocol, so it needs no feature flag. Each protocol stage has a
   named optional flag and exact dated `COMPAT(...)` tags.
6. The plan names `$PASEO_HOME/turn-diffs/`, the data-model section, and the Baseline glossary edit.
7. The directory-backed query key includes `agentId` and `latest | turnRecordId`, preventing
   same-cwd collisions.

#### Design attack

1. Accepted and measured. Experiment B sets 100 ms warm, 750 ms cold, and 5 s hard budgets; a
   persistent index and in-flight capture sharing keep refresh cost bounded.
2. Accepted. The plan states that Paseo refs are visible to ref listing, bundles, and mirror pushes.
3. Partial pushback. Archive releases active refs and the last workspace clears its baseline, but
   completed records remain because agent/workspace archive is recoverable History. Hard delete,
   age/count retention, and bootstrap remove records.
4. Accepted. The plan states that untracked secrets enter the user's object database, can be pinned
   by refs, and can remain in frozen diff text under `$PASEO_HOME`.

#### Q1 to Q6

1. Stage 0 has no user-facing button. Stage 1 uses Set baseline, Reset baseline, and Clear baseline;
   Reset replaces the prior slot only after the new capture commits, leaves no history or undo, and
   labels that destruction explicitly.
2. Latest turn binds the currently focused agent when selected, returns the exact resolved record
   and observed interval, and includes both agent and turn selector in the query key.
3. Use `subscribe_checkout_diff_request`; keep `agent.turn_diff.get` absent; call
   `scheduleRefreshForCwd` on lifecycle transitions.
4. Use one start ref keyed by safe daemon `turnRecordId`, cap records at 20 per agent, and batch
   cleanup. Pushback: provider ids do not exist before capture and can be invalid ref components;
   an end ref is unnecessary after the structured result freezes.
5. Await the persistent-index start capture before invoking the provider. A concurrent capture is
   incorrect, not a latency fallback. The 5 s timeout fails open.
6. The revised Verification, module, protocol, store, glossary, keying, and state sections address
   the standards audit.

#### REVISE items

1. Live diffs are tree-to-tree against a shared ephemeral now capture, with the measured per-refresh
   cost stated.
2. Turn and baseline modes use the existing subscription; the one-shot turn-diff RPC is absent.
3. Cleanup now distinguishes active refs, baseline refs, frozen History, hard delete, retention, and
   bootstrap, and documents repository/secret side effects.
4. Capture uses a persistent index, measured latency budgets, an awaited pre-provider start, and an
   async record-bound terminal capture.
5. The client has one compare axis, a bound focused agent, resolved interval labels, and complete
   query-key identity.
6. Verification follows local limits; protocol stages have named dated flags; storage and doc paths
   are explicit; the module has no new `-manager` name.

## Round 2 — cold review (Grok)

Revision 2 answers round 1 on paper and then spends the savings on a freeze store, a HEAD-reseed
rule that throws away the warm index, and a protocol story that does not match this branch. I could
not approve it.

### Fact-check

Verified:

1. `pendingRun.stagedEvents` really does buffer provider events until `startTurn()` resolves
   (`packages/server/src/server/agent/agent-manager.ts:3478-3481`). Awaiting the start capture
   before `session.startTurn()` is the only way to keep those edits out of the start tree.
2. `CheckoutDiffRefs` already has `targetRef` and `includeUntracked`
   (`packages/server/src/utils/checkout-git.ts:201-206`). Tree-to-tree with `includeUntracked: false`
   is a real extension of the existing plumbing, not a new diff engine.
3. Experiment A's false deletion is still how the live capture path works on this branch:
   `resolveCheckoutDiffRefs` with `compare.capture` returns `{ baseRef: treeOid, includeUntracked: true }`
   (`checkout-git.ts:3218-3223`). `listCheckoutFileChanges` then prefers the tracked `D` over the
   `ls-files` untracked marker (`checkout-git.ts:583-593`). Frozen terminal diffs currently go
   through that same path (`turn-diff-service.ts:257-265`). Revision 2 is right to abandon it.
4. `TOTAL_DIFF_MAX_BYTES` is 2 MiB of unified-diff text (`checkout-git.ts:2034`). Structured
   `ParsedDiffFile[]` is capped at `CHECKOUT_DIFF_MAX_STRUCTURED_BYTES` = 24,117,208 bytes
   (`checkout-git.ts:2040-2041`, asserted in `checkout-git.test.ts:1446`).
5. Git process limits are global, default 64 starts/s and 8 in flight
   (`docs/data-model.md` Git process limits; `git-process-scheduler.ts:8-10`). Every command,
   including watcher diffs and captures, shares both caps (`docs/data-model.md:293-295`).
6. `CheckoutErrorCodeSchema` is a closed enum (`messages.ts:2033-2038`). `AgentTurnRecordSchema.outcome`
   is already an open `z.string()` with an explicit comment that closed daemon-to-app enums cannot
   be gated after ship (`messages.ts:1738-1741`).
7. Protocol objects are not strict. Unknown keys are stripped at the Zod boundary
   (`messages.tool-call-schema.test.ts:71-72`; `messages.wire-compat.test.ts:17-18`). zod-aot
   inbound validators keep unknown keys (`docs/protocol-validation.md`).
8. Discriminated unions are already first-class in `messages.ts` and in the zod-aot regression tests
   (`docs/protocol-validation.md` Regression Tests). A nested `z.discriminatedUnion("mode", ...)`
   here is not a new compiler shape.

Wrong or incomplete:

9. **"Use the existing `packages/server/src/server/turn-diff/` directory"** and **"already-landed
   draft `turnId` selector"**. Both exist, and neither matches the plan. The directory already has
   `capture.ts`, `turn-diff-store.ts`, `turn-diff-service.ts`, `baseline-store.ts`, and tests. There
   is no `store.ts`, `baseline.ts`, or `lifecycle.ts`. `CheckoutDiffCompareSchema` already carries
   `turnId: z.string().optional()` (`messages.ts:2045-2052`), and
   `handleSubscribeTurnDiffRequest` passes that field into `resolveTurn` as the daemon record id
   (`checkout-session.ts:606`). The plan's "if it has shipped" hedge is false on this branch. The
   closing line "No prior turn-diff or baseline implementation existed before this local work" is
   also false.
10. **`agent_stream` is delivered only for viewed agent sessions.** Only for clients that advertise
    `selectiveAgentTimeline` (`session.ts:1196-1203`, `session.ts:1223-1228`;
    `client-capabilities.ts:2-5`). Sessions without that cap still get every `agent_stream`. The
    subscription conclusion is still right. The factual claim is not.
11. **`CheckoutDiffManager.buildTargetKey` / `normalizeCompare` know two modes.** They still do.
    `normalizeCompare` rewrites anything that is not `uncommitted` into `mode: "base"`
    (`checkout-diff-manager.ts:149-172`). `buildTargetKey` is `[cwd, mode, baseRef, capture.treeOid,
ignoreWhitespace]` (`checkout-diff-manager.ts:174-182`). No `agentId`, no `turnRecordId`, no
    `latest`. `CheckoutDiffCompare` in `checkout-git.ts:835-841` is still `"uncommitted" | "base"`.
    Turn mode is a session-layer fork (`checkout-session.ts:529-531`, `586-639`), not a manager
    target. Revision 2 never says how a `turn` compare with omitted `turnRecordId` re-resolves on
    refresh, or how the target key incorporates the selector. An implementer who "just adds two
    modes" will have same-cwd Latest turn subscriptions share one target and then watch HEAD.
12. **Current capture does not reuse the index.** `capture.ts:224-246` always `read-tree --empty`,
    then `read-tree HEAD`, then `add -A`. The persistent file is a path, not a warm cache. The
    plan describes a different machine than the one already in tree.
13. **`checkpointBaseline` on the wire already includes `treeOid`**
    (`messages.ts:4762-4772`, create response `messages.ts:2196-2205`). Revision 2 says the tree
    OID stays daemon-internal. That is a change to this branch's protocol, not a description of it.
    `docs/data-model.md:66-72` and `:492-513` already document a turn-diff store whose ref names
    (`refs/paseo/{serverId}/captures/turn-{turnRecordId}`) do not match revision 2
    (`refs/paseo/{serverId}/turns/{agent-id-hash}/{turnRecordId}/start`).
14. **Canceled turns.** The plan freezes completed, failed, and canceled. `finishTurn` currently
    abandons canceled (`turn-diff-service.ts:185-186`). Fine as a planned change. Do not pretend
    the service already does it.

### Standards

- Zero complexity budget: the freeze store, freeze journal, results files, and HEAD-reseed rule
  each need a current benefit. I could not find one that end refs plus a reused index do not
  already provide. See (a) and (b) below.
- `docs/coding-standards.md` wants a directory module with filenames that do not repeat the
  directory (`turn-diff/store.ts`, not `turn-diff-store.ts`). The plan names the right files and
  then points at a directory that already has the wrong ones, with no rename/delete list.
- Protocol: new fields optional, no narrowing, no transforms. The proposed `turn` branch requiring
  `agentId` is fine for a new gated mode (old apps never send it). Folding the existing optional
  `turnId` into a required `turnRecordId` without a `COMPAT(turnDiffSelector)` alias is not, because
  that selector is already on this branch.
- `docs/architecture.md:291` gates new _emitted_ enum values. Open `z.string()` for `outcome` on
  daemon-to-app payloads is the correct exception, and the schema already says why
  (`messages.ts:1738-1741`). Do not "fix" this into `CheckoutErrorCodeSchema`-style enum.
- `docs/agent-lifecycle.md`: archive is a soft delete; History restore is real. Keeping completed
  records across archive is consistent with that contract.
- `docs/glossary.md` still has no Baseline entry. The plan says to add one and has not.
- `docs/rpc-namespacing.md`: `checkout.checkpoint.create.request` and `agent.turns.list.request`
  match existing dotted pairs. `agent.turns.list` is already in `messages.ts:1745-1758` even though
  the plan parks it in Stage 3.

### Design attack

The write-tree idea is still sound. The revision 2 _surround_ is not.

A materially simpler shape, given this codebase:

1. Persistent alternate index, reused across commits, serialized per worktree.
2. Pin start and end as hidden refs in `refs/paseo/{serverId}/...`.
3. Live and historical views both call `listCheckoutFileChanges` / `getCheckoutDiff` as
   tree-to-tree (`baseRef` + `targetRef`, `includeUntracked: false`).
4. `CheckoutDiffManager` owns watch, debounce, fingerprint, and refresh. A `turn` target key
   includes `agentId` plus `latest` or an explicit record id, and `latest` re-resolves every
   refresh from the store.
5. No `results/` directory, no freeze journal, no second "return these files as-is" path.

That is the Changes pipeline plus two refs. Revision 2 adds a rendered-diff replica, a journal for
the replica, a HEAD-reseed policy that makes the replica's capture cold, and a session-layer turn
fork the manager still does not know about.

Unconfronted, still:

- **Sparse checkout / skip-worktree.** `read-tree HEAD` into an alternate index does not copy the
  real skip-worktree bits. Copying `.git/index` does (`S` entries in a `/tmp` clone). The plan has
  no test.
- **Linked worktrees** are handled if identity is `(git-common-dir, worktree-root)`. Good. The
  alternate index must stay under `$PASEO_HOME`. Putting `GIT_INDEX_FILE` inside the worktree
  makes `git add -A` stage the index file. The plan's path is correct; add a test so nobody moves
  it.
- **LFS clean filters** can blow the 5 s budget. Fail-open is right. Sharing the global 8-slot
  scheduler with watcher diffs is not addressed. See (i).
- **Submodules** unmentioned.
- **Multiple daemons, one repo.** `serverId` namespacing is the right split. `PASEO_SERVER_ID` is
  not validated (`server-id.ts:43-60`), so a bad override is an invalid ref. See (e).
- **Merge conflicts in the real index.** `write-tree` on a copied unmerged index fails until
  `add -A` restages worktree content (measured). The capture sequence already runs `add -A` first,
  so this is a documented failure mode, not a veto, if you copy the real index.
- **Stage order.** Stage 0 as an unflagged capture core is right. Advertising Stage 1's flag only
  with Stage 2 is right. The branch has already mixed Stage 1–3 protocol into one soup. The plan
  needs a keep/delete list or the stages are theater.

The prompt-path await is a real tension the plan never names.
`startPendingForegroundTurn` comments that without a turn-diff service, this function must not
await, because steer and replacement ordering depends on reaching `startTurn()` synchronously
(`agent-manager.ts:2175-2178`). Then it awaits `prepareTurn` anyway. During that window `hasRun`
is true, `activeForegroundTurnId` is still null, and `lifecycle` is still not `running`
(`streamAgent` sets those after the await, `agent-manager.ts:2253-2274`). `steerAgentRun` returns
unavailable (`agent-manager.ts:2450-2452`). A second `streamAgent` throws "already has an active
run" (`agent-manager.ts:2234-2246`). Capture-before-startTurn is correct for the tree. It is not
free. The plan has to own the idle-but-busy window and the documented sync invariant, not only
the staged-events argument.

### Round 1 pushbacks

**Archived agents keep completed records.** Accept. Archive is a soft delete
(`docs/agent-lifecycle.md`). History restore is a user action. Terminal records with no live refs,
bounded by 20 per agent and 30 days, do not resurrect the original prune-on-archive problem.
Hard delete, retention, and bootstrap still have to remove records, results, journals, and refs
together. The plan says that.

**Refs use daemon `turnRecordId`.** Accept. The start capture runs before `startTurn()` returns a
provider id (`agent-manager.ts:2178` then `2184`). Provider ids are not guaranteed ref-safe. The
durable identity is the daemon UUID the plan already allocates first.

**Stage 0 needs no flag.** Accept. A stage with no protocol has nothing to put on
`server_info.features`. Named dated flags on the protocol stages are enough. Round 1's "name the
Stage 0 flag" item assumed Stage 0 still grew schemas.

### Coordinator concerns

**(a) Frozen `ParsedDiffFile[]` vs end refs.** End refs win. Keep a cheap `end` ref, recompute
tree-to-tree through `CheckoutDiffRefs`. That is one pipeline, the one Changes already uses.

Frozen results are a second pipeline. Historical Latest turn already bypasses the manager and
returns stored files (`checkout-session.ts:617-624`). `ignoreWhitespace` on that path is a no-op:
the hunks were parsed under whatever whitespace setting happened to be in force at freeze
(`turn-diff-service.ts:257-265` does not even pass the subscriber's flag into the freeze). Toggle
the control after the turn ends, get the wrong diff. An end ref plus `getCheckoutDiff({ ignoreWhitespace })`
does the obvious thing.

Disk: one frozen result can be up to ~24 MiB of structured JSON, times 20 turns, times every
agent. The git objects already exist in the user's odb from `write-tree`. The result file is a
second copy of the rendered secret text, which the plan already admits. An end ref is a 41-byte
SHA plus a refname.

Journal: you still need one for "write ref, then write JSON record" (crash between those). You do
not need a freeze journal if there is no freeze. Bootstrap already sweeps refs without records in
the current store (`turn-diff-store.ts:136`). Write the end ref first, then the record. A ref
without a record is an orphan and gets pruned. A record without a ref can mark `captureFailed`.
That is the existing journal model, not a new `journal/{operationId}` machine.

Drop `results/`. Keep start and end refs until retention.

**(b) Reseed on HEAD change.** No. It is not necessary, and it falsifies the 100 ms warm budget.

Measured on a `git clone --no-hardlinks` of this repo at `/tmp/paseo-turn-diff-r2.BjYaXd` (4254
files, 185 MiB), then deleted:

| Seed              | first `add -A` | after commit, no reseed     | after commit, `read-tree HEAD` then `add -A` |
| ----------------- | -------------- | --------------------------- | -------------------------------------------- |
| empty             | 0.35 s         | n/a                         | n/a                                          |
| `read-tree HEAD`  | 0.24 s         | n/a                         | 0.24 s                                       |
| copy `.git/index` | 0.03 s         | 0.03 s, same tree as reseed | 0.24 s                                       |

After a commit, the copied index plus `add -A` produced the same tree as a full HEAD reseed. The
plan's "reseed when HEAD changes" rule would make every commit-every-turn workflow a cold capture.
That is the common agent workflow. The warm index is the whole point of Experiment B. This rule
throws it away.

Seeding from HEAD vs empty: ignore rules apply only to untracked paths. Confirmed:

- empty seed: tracked-but-ignored `force-added.bin` absent (0), untracked ignored file absent,
  untracked non-ignored present.
- HEAD seed: `force-added.bin` present only after it is in HEAD. An _uncommitted_ `git add -f`
  is missing from a HEAD-seeded index (0) and present in a copied real index (1).
- copied real index: first capture is already warm (stat cache intact). Index format on this
  clone was DIRC v4, 4255 entries, `core.splitIndex` unset.

Copying `.git/index` is simpler and warmer than `read-tree HEAD`. Failure modes, measured:

- Unmerged real index: `write-tree` on the copy fails with `git-write-tree: error building trees`.
  `add -A` then `write-tree` succeeds. Capture already runs `add -A` first.
- Real `.git/index.lock` does not block `GIT_INDEX_FILE` pointing at a copy. The alternate's own
  `.lock` does (`Unable to create '...index.lock': File exists`). Per-worktree serialization
  covers one daemon. Two daemons with different `$PASEO_HOME` have different alternate paths.
- Split index, skip-worktree, intent-to-add, index v2/v3/v4: copy preserves whatever the real
  index had. `read-tree HEAD` does not. If you copy, refuse or flatten split-index rather than
  copying `index` without `sharedindex.*`.
- Do not copy across filesystems without noticing; `GIT_INDEX_FILE` just needs a regular file.

Recommended capture: copy or reuse the real index once, then only `add -A` + `write-tree` until
ignore inputs change. Invalidate on `.gitignore` / `info/exclude` / `core.excludesFile`, not on
HEAD.

**(c) Existing directory and `turnId` selector.** Both exist. The sentence must go, replaced by an
inventory: keep `capture.ts`; rename `turn-diff-store.ts` → `store.ts`, `baseline-store.ts` →
`baseline.ts`, `turn-diff-service.ts` → `lifecycle.ts` (or justify the current names); treat
`turnId` on `CheckoutDiffCompareSchema` as shipped; add `turnRecordId` as the new field with a
dated `COMPAT(turnDiffSelector)` alias. "Name new files" is how you get two stores.

**(d) `agent_stream` as refresh signal.** For modern clients, yes, it cannot be. Selective
delivery skips unviewed agents (`session.ts:1223-1228`). Old clients still receive every stream.
Use the checkout-diff subscription either way. `checkout_diff_update` is already fanout from
`CheckoutDiffManager`, independent of the viewed-timeline set.

**(e) `{agent-id-hash}` and `{serverId}`.** Agent ids are UUIDs. `git check-ref-format
refs/paseo/550e8400-e29b-41d4-a716-446655440000/x` succeeds. The hash is longer than the UUID and
hides nothing the user cannot already see in `$PASEO_HOME/agents/`. Drop it.

Generated `srv_<base64url>` ids are valid ref components (measured `srv_zDOGQtN8Xav-`).
`PASEO_SERVER_ID` is not constrained (`server-id.ts:43-60`). Values like `foo..bar`, `foo.lock`,
`foo bar` fail `git check-ref-format`. `refs/paseo/srv_test.lock/x` also fails: a path component
may not end in `.lock`. Sanitize, or reject, `serverId` before interpolating it into a ref.

**(f) Discriminated union and extra keys.** Zod strips unknown keys on non-strict objects. An old
client sending `{ mode: "uncommitted", baseRef: "origin/main", ignoreWhitespace: true }` against
the proposed `uncommitted` branch will parse; `baseRef` is dropped. That is compatible in the
old-app-to-new-daemon direction. New apps must not send `turn` / `checkpoint` until the flags
exist. Add a wire-compat test for that exact payload. zod-aot already compiles nested
discriminated unions; still run generation and keep a regression next to
`packages/protocol/tests/validation/ws-outbound.test.ts` if `resolvedCompare` sits on the hot
outbound envelope.

**(g) Open `z.string()` vs enum for `outcome`.** Open string is right. `docs/architecture.md:291`
is about gating new values _when the schema is a closed enum that old apps validate strictly_.
Daemon-to-app status that will grow (`abandoned`, `captureFailed`, later ones) cannot be a closed
enum without a client cap and a downgrade path. That is exactly why `AgentTurnRecordSchema.outcome`
is already open. `CheckoutErrorCodeSchema` is a small stable failure set on a different object.
Do not copy it here.

**(h) `turn` target key and `latest`.** The plan does not say. `normalizeCompare` currently eats
the mode. `buildTargetKey` currently cannot distinguish two Latest turn views on the same cwd.
Required: after normalize, a turn target is `{ mode: "turn", agentId, turnRecordId?: string,
ignoreWhitespace }`. Key includes `agentId` and `turnRecordId ?? "latest"`. On each refresh,
`latest` calls `store.latestForAgent(agentId)` again so a newly bound start record replaces the
previous one without a new subscribe. `scheduleRefreshForCwd` stays the lifecycle poke
(`checkout-diff-manager.ts:117-125`). Frozen-result short-circuit, if it survives (a), cannot live
in this target: it is not a git compare.

**(i) Git process limits vs 5 s timeout.** Captures can be starved, and then fail-open.

`captureWorktree` races the whole sequence against 5 s and aborts (`capture.ts:289-316`).
`getRemainingTimeout` is computed _before_ `runGitCommand` waits for the scheduler
(`capture.ts:85-90`, `run-git-command.ts:521-522`). Queue wait counts against the outer deadline.
Default concurrency is 8, shared with working-tree diff/status traffic that a live Latest turn
view itself generates (now-capture `add -A` + `write-tree` + structured tree-to-tree, debounce
150 ms, `checkout-diff-manager.ts:8`). A busy checkout can sit a start capture in the queue until
the 5 s gun fires. Outcome: prompt runs, record is `captureFailed`, Changes says the turn diff is
unavailable, even though git is healthy.

Per-command `timeout` does _not_ include queue wait (timer starts in `startCommand` after admit).
The capture-level 5 s does. There is a `high` git priority (`run-git-command.ts:31-32`) and
captures do not use it.

Start capture is also on the prompt critical path, serialized per worktree with now-captures
(`capture.ts:141-157`). A live pane refresh can delay the next prompt's start tree.

The plan must: use high priority for start capture; time the 5 s from process admit, not enqueue;
say what happens when the per-worktree queue holds a now-capture in front of a start capture;
and not treat fail-open as "git was too slow" when the scheduler was full.

### Round 1 REVISE items

1. Live tree-to-tree: **yes** as design. This branch still implements the broken capture path.
2. Subscription, no `agent.turn_diff.get`: **yes** as design. Daemon target identity is still
   unspecified, and turn mode is still a session fork.
3. Archive/refs/secrets: **yes**, with the archive pushback accepted. Frozen results then re-create
   a secret and whitespace problem the end ref would not have.
4. Latency budget and persistent index: **no**. HEAD reseed makes the warm budget fictional for
   commit-every-turn, current `capture.ts` never reuses the index, and the 5 s timeout can fire on
   scheduler queue.
5. One compare axis and query-key identity: **mostly**. Client key is specified. Daemon
   `buildTargetKey` / `latest` re-resolution is not. Dirty-state expiry carve-out is specified;
   `compare-mode-store.ts` already exists and is unnamed.
6. Process/docs/module: **no**. Verification is fixed. Stage 0 flag pushback is accepted. The
   module, protocol, and data-model text describe files and schemas that are not the ones on this
   branch, and glossary Baseline is still missing.

### Nits

- `checkoutDiffQueryKey` in `docs/architecture.md:341` is already stale versus
  `packages/app/src/git/query-keys.ts:24-42`. Revision 2's key update is the rewrite, not an
  append.
- COMPAT dates say 2027-02-24 in the plan and 2027-02-23 in `messages.ts:3478-3481`. Pick one.
- `finishTurn` abandoning canceled is a behavior change. Put it in the lifecycle tests explicitly.
- Do not advertise `checkoutCheckpoints` without `turnDiffs` if Stage 1 is not a release. The
  branch currently can.

VERDICT: REVISE

1. (Correctness) Drop `results/` and the freeze journal. Pin a cheap `end` ref and recompute
   tree-to-tree through `CheckoutDiffRefs`, including `ignoreWhitespace`, for live and historical
   turns. Bootstrap sweeps end refs without records the same way it already sweeps start refs.
2. (Latency) Do not reseed the capture index when HEAD changes. Reuse it across commits, or seed
   by copying the real `.git/index` (0.03 s first `add -A` vs 0.24 s after `read-tree HEAD` on this
   repo). Invalidate on ignore-source changes. Document copy failure modes: unmerged entries need
   `add -A` before `write-tree`; split-index must copy or flatten `sharedindex.*`; the alternate
   `.lock` is the serialization token; keep the file out of the worktree.
3. (Correctness) Specify turn targets in `CheckoutDiffManager`: `normalizeCompare` must not coerce
   `turn`/`checkpoint` to `base`; `buildTargetKey` includes `agentId` and `turnRecordId ?? "latest"`;
   omitted `turnRecordId` re-resolves on every refresh via `latestForAgent`.
4. (Correctness) Start capture vs git scheduler: high priority, 5 s measured from admit not
   enqueue, and an explicit rule when a now-capture holds the per-worktree lock. Fail-open may not
   mean `captureFailed` when the command never started. Name the idle-but-busy window while capture
   awaits before `startTurn()`, against `agent-manager.ts:2175-2178`.
5. (Standards) Inventory this branch. `turn-diff/` and `turnId` have shipped in a different shape
   than revision 2. Keep/rename/delete list for files and for `treeOid` / `turnId` /
   `checkpointBaseline` wire fields. Remove "if the already-landed draft `turnId` selector has
   shipped" and "No prior turn-diff or baseline implementation existed". Add Baseline to
   `docs/glossary.md`. Sanitize `serverId` before it becomes a ref component; stop hashing agent
   UUIDs.

## Round 2 — implementation review (Codex), branch `turn-diffs`, range `40b372deb..HEAD`

All 19 changed `*.test.ts` files pass individually; `npm run typecheck` and `npm run lint` pass.

### Findings

1. **BLOCKER — `record_finalized` crash recovery destroys a completed turn diff.** `completeTurn()`
   journals `record_finalized` before writing the completed record (`turn-diff-store.ts:293-327`);
   recovery keeps the result only if the separately loaded record is already terminal, otherwise
   deletes the frozen result and marks the record abandoned (`turn-diff-store.ts:341-365`). Crash
   between `writeJournal(record_finalized)` and `writeRecord(completed)` → valid result deleted,
   turn permanently `abandoned`. The recovery test (`turn-diff-store.test.ts:194-267`) writes an
   already-terminal record to both locations and never models this ordering.
2. **BLOCKER — "Latest turn" can select a background agent.** `getFocusedAgentId()` falls back to
   the sole agent found anywhere when the active tab is not an agent
   (`workspace-layout-actions.ts:1171-1193`); `diff-pane.tsx:1315` and
   `use-working-diff.ts:151-156` enable and select Latest turn from it. Browser/terminal/file tab
   focused + one inactive agent tab → that agent's diff is shown.
3. **MAJOR — the persistent index does not exist; live refreshes add a large scan to the prompt
   path.** Captures and diffs share one per-worktree index (`capture.ts:160-188`); every capture
   runs `read-tree --empty`, `read-tree HEAD`, `add -A` (`capture.ts:219-253`); every diff refresh
   runs `read-tree <treeOid>` through the same mutex and holds it for the whole
   diff/highlighting (`capture.ts:178-188`, `checkout-git.ts:3359-3368`). Measured on a clone:
   cold capture 342 ms, warm `add -A`+`write-tree` 46 ms, capture-diff refresh 513 ms. A live pane
   refresh delays the next prompt's start capture and forces it cold.
4. **MAJOR — manual baseline replacement has two unjournaled ref-leak windows.**
   `checkout-session.ts:320-346` pins the new ref, replaces JSON, releases the old ref; a crash
   after step 1 or step 2 leaks a ref that bootstrap never prunes (`turn-diff-store.ts:403-423`
   prunes only `turn-` refs; `turn-diff-store.test.ts:344-381` asserts manual refs survive).
5. **MAJOR — completed turns ignore the whitespace setting while the UI claims it is active.**
   Freeze requests an unfiltered diff (`turn-diff-service.ts:244-274`); frozen responses ignore
   the subscription's `ignoreWhitespace` (`checkout-session.ts:617-624`); the control stays enabled
   (`diff-pane.tsx:728-735`). Whitespace-only turn with Hide whitespace on: hidden while active,
   appears at terminal.
6. **MAJOR — compare state is still two axes.** `compare-mode.ts:13-29` layers `captureSelection`
   over `gitDiffMode`; separate Zustand store (`compare-mode-store.ts:4-39`); `use-working-diff.ts`
   subscribes to both; the test constructs simultaneous base + checkpoint selections
   (`compare-mode-store.test.ts:25-42`). Flag loss on reconnect resubscribes to a hidden git mode
   without a user selection.
7. **MAJOR — a failed Set baseline covers unrelated modes.** `actionError` is cleared only by
   re-invoking Set baseline (`diff-pane.tsx:299-315`); `computeCaptureRetryError()` returns it
   before checking the mode (`diff-pane.tsx:329-341`). No dismiss.
8. **MAJOR — typed client surface incomplete.** `DaemonClient.getCheckoutDiff()` drops `turnState`
   (`daemon-client.ts:3708-3725`); `agent.turns.list` exists (`session.ts:7031-7073`,
   `messages.ts:1745-1759`) with no `DaemonClient` method.
9. **MINOR — test hygiene.** `as` casts on `JSON.parse` in `changes-pane.spec.ts:93,122,154,177,222`;
   real 1 s timer + polling in `capture.test.ts:211-243`; fake provider uses `setTimeout(...,0)`
   (`turn-diff-service.test.ts:50-60`). No new `vi.mock`/`spyOn`/JSDOM/weak assertions/`any`.
10. **MINOR — every non-English locale received English copy** (`ar.ts:888-899`, `es.ts:919-930`,
    `ja.ts:899-910`, `zh-CN.ts:880-891`, …).

### Verified, no finding

- Every index-sensitive checkpoint/turn invocation uses `GIT_INDEX_FILE`: name-status
  `checkout-git.ts:519-525`, untracked `:561-568`, numstat `:660-675`, per-file `:717-733`; wrapper
  `:3359-3368`. Regression test `checkout-git.capture.test.ts:9-52` asserts the structured path.
- Start capture completes before `session.startTurn()` (`agent-manager.ts:2167-2189`); rejected
  starts discard record/ref (`:2195-2209`); closure abandons synchronously (`:3404-3409`); terminal
  identity is taken before terminal mutation (`:3872-3885`); `finishTurn()` removes the active
  identity before its first await (`turn-diff-service.ts:178-186`). Stale terminal cannot consume a
  newer record. Fail-open verified (`turn-diff-service.test.ts:384-425`).
- Atomic JSON writes; retention, hard delete, own-server ref scoping, `--git-dir` cleanup
  (`turn-diff-store.ts:377-437`, `capture.ts:191-200`).
- Protocol additions optional/open, COMPAT-tagged, registered, wire-compat + zod-aot pass. Flags
  advertised only after store init (`bootstrap.ts:913-928`, `websocket-server.ts:1701-1704`).
- Manager target key includes tree OID + whitespace (`checkout-diff-manager.ts:149-181`);
  agent/turn selectors in the outer subscription and client query key (`checkout-session.ts:590-657`,
  `query-keys.ts:24-42`); `latest` re-resolves per outer refresh; transitions call
  `scheduleRefreshForCwd` (`turn-diff-service.ts:314-316`).
- Capture modes disable review attachment publication and review actions
  (`diff-pane.tsx:1425-1433`, `:1567-1584`).

### Plan-vs-code drift

Persistent index promised, not implemented; one compare axis promised, overlay implemented;
compound recovery does not cover manual baselines; `agent.turns.list` implemented in Stage C with no
client wrapper; frozen results match the plan but the whitespace control stays live; later commits
rewrite earlier ones (`e50f3d95b`→`aa27266ba`, `d898b58fb`→`aa27266ba`).

### Design recommendation

Keep start and end refs; recompute tree-to-tree on demand. Removes the frozen-result path, the
`finalize_prepared`/`diff_persisted`/`record_finalized` transaction, ~23 MiB structured JSON per
turn (pretty-printed by `atomic-file.ts:23-24`; 20 turns can exceed ~460 MiB per agent), and the
second copy of rendered secrets under `$PASEO_HOME`. End refs pin captured blobs for the retention
period; document and consider shorter retention.

VERDICT: REVISE — (1) roll `record_finalized` forward; (2) stop inferring Latest turn from
background agents; (3) separate capture and diff indexes, restore a warm capture; (4) journal and
reconcile baseline ref replacement; (5) truthful whitespace, preferably via start/end refs; (6) one
discriminated compare selection; (7) scope and clear Set baseline errors; (8) preserve `turnState`
and expose `agent.turns.list` in `DaemonClient`.

## Round 2 — consolidation (Claude, coordinator)

### Adjudications

- **Grok fact 3 (false deletion still on the branch): refuted.** Codex traced every index-sensitive
  git call on the checkpoint/turn path under `GIT_INDEX_FILE` and the regression test asserts the
  structured result. The branch's live path is correct today. Grok's point survives only as the
  design argument that tree-to-tree removes that env plumbing.
- **Grok (h) (manager must own turn targets): not a defect.** The manager key already carries the
  resolved tree OID; the session layer re-resolves `latest` per refresh. The tree-to-tree refactor
  keeps that shape: the key is the start tree OID.
- **Frozen results vs end refs: unanimous across round 1, Grok, and Codex.** Decision: start and
  end refs, recompute on demand. This deletes Codex 1 and 5 rather than patching them.
- **Index seeding: decision.** One persistent capture index per worktree under `$PASEO_HOME`,
  seeded by copying the real `.git/index`, reused across HEAD changes, invalidated only when ignore
  sources change. Live views diff start tree → ephemeral now-capture; no materialized diff index.
  Cost: one warm `add -A` + `write-tree` per watcher refresh (~46 ms here); new blobs for changed
  content land in the user's odb on each refresh — bounded, documented.
- **Canceled turns get an end capture.** `abandoned` only for closure, restart, and pending-turn
  cancellation.
- **Capture scheduling.** Start capture at `high` git priority; the deadline stays bounded because
  prompt latency is the constraint; the failure record carries why (queued vs running vs git
  error). A now-capture must not sit in front of a start capture.
- **Idle-but-busy window before `startTurn()`:** accepted; the stale comment gets rewritten and the
  window gets a steer/replace test.
- Open `z.string()` `outcome` is correct (Grok g). `checkpointBaseline.treeOid` stays on the wire as
  the branch has it. Prior commit hygiene is noted, not rewritten.

### Required changes for the round-2 fix (ranked)

1. [blocker] Start + end refs; delete `results/`, the freeze transaction, `withCaptureIndex`
   materialization, and the `GIT_INDEX_FILE` plumbing in `checkout-git.ts`. Live: start → now
   capture; completed: start → end; both via `getCheckoutDiff` with `baseRef` + `targetRef`,
   `includeUntracked: false`. Ordering: write ref, then record. Bootstrap prunes refs in this
   server's namespace with no record and marks records with missing refs `captureFailed`.
   Retention and hard delete remove both refs with the record.
2. [blocker] Latest turn binds only the active agent tab (Codex 2), with the
   browser-focused-plus-background-agent test.
3. [major] Warm capture index as decided above (Codex 3, Grok b/12). Unmerged real index: `add -A`
   before `write-tree`. Split index (`core.splitIndex`/`sharedindex.*`): fall back to a
   `read-tree HEAD` seed. Index file stays outside the worktree (test). Warm budget ≤ 100 ms p95 on
   this checkout.
4. [major] Baseline ref safety (Codex 4): pin new ref → replace record → release old ref; bootstrap
   reconciles baseline refs against baseline records. Tests for both crash orderings. No journal.
5. [major] One discriminated compare selection (Codex 6); delete the `compare-mode-store.ts`
   overlay; dirty-expiry only for git modes; flag loss falls back to the derived git mode once,
   explicitly.
6. [major] Set baseline error scoped to the action, cleared on mode change, dismissable (Codex 7).
7. [major] `DaemonClient` keeps `turnState`; add `listAgentTurns()` with tests (Codex 8).
8. [major] Capture scheduling as decided above (Grok i).
9. [major] Canceled turns capture an end tree; update lifecycle tests.
10. [minor] Validate `serverId` as a ref component at ref-name construction (Grok e).
11. [minor] Rewrite the `agent-manager.ts:2175-2178` comment to the real invariant; test steer and
    replace during the capture window.
12. [minor] Test hygiene (Codex 9): schema-parse intercepted envelopes; deterministic adapters
    instead of timers.
13. [minor] Locales per `docs/i18n.md` (Codex 10).
14. [minor] `turn-diff/store.ts`, `turn-diff/lifecycle.ts`, `turn-diff/baseline.ts`; keep
    `capture.ts`.
15. [docs] `TURN-DIFF-PLAN.md` v3 (decisions and branch inventory, no hedges); `docs/data-model.md`
    turn-diff section; `docs/architecture.md` query-key row; `docs/glossary.md` Baseline; one COMPAT
    date.

## Round 2 — response (Codex fixer)

All 15 required changes are implemented. There is no pushback on the coordinator's
adjudications.

### Required changes

1. **Pinned start and end trees; tree-to-tree diffs.** `d0ec73f0f` replaced rendered results and
   the freeze journal with start/end tree OIDs and refs in `turn-diff/store.ts` and
   `turn-diff/lifecycle.ts`. It writes each ref before its record, removes both refs during
   retention and hard delete, prunes orphan refs during bootstrap, and fails records whose start
   ref is missing. `68f3c1eef` applies the same missing-ref failure rule to terminal records whose
   end ref is missing. `e22419914` routes active and terminal turn comparisons through
   `getCheckoutDiff` with `baseRef`, `targetRef`, and `includeUntracked: false`; removes capture
   materialization and the `checkout-git.ts` alternate-index plumbing; and retains the regression
   proving a captured untracked file changed later is modified rather than deleted.
2. **Active-agent-only Latest turn.** `464b7c044` binds `latest` to the active agent tab in the
   focused pane. `workspace-layout-store.test.ts` covers a browser-focused pane with a background
   agent, and `changes-pane.spec.ts` selects the active agent before exercising Latest turn.
3. **Warm capture index.** `0fa1efcd5` adds one persistent capture index per worktree identity under
   `$PASEO_HOME`, outside the worktree. It copies a normal real index, uses `read-tree --empty` plus
   `read-tree HEAD` for split/shared indexes, tolerates an unmerged source index by restaging the
   worktree, reuses the index across HEAD changes, fingerprints all ignore sources, invalidates
   after capture failure, serializes captures per worktree, and shares concurrent now-captures.
   Tests cover every listed invariant, including proving `add -A` cannot stage the capture index.
   `2b8b8edca` reduces identity discovery to one `rev-parse` and brings the measured warm p95 below
   the required budget.
4. **Baseline ref safety.** `0519ed08f` implements pin-new → replace-record → release-old ordering
   and reconciles baseline refs with baseline records at bootstrap. `baseline.test.ts` covers both
   crash orderings without a journal.
5. **One compare selection.** `2a2727541` moves one discriminated selection into the review store,
   deletes `compare-mode-store.ts` and its test, limits dirty-state expiry to `uncommitted` and
   `base`, and explicitly resets capture selections once when a known feature flag disappears.
   `31f421b1b` makes the discrimination complete by adding an explicit `checkpoint` variant rather
   than sharing the `base` variant.
6. **Scoped Set baseline state.** `429409e51` scopes pending, success, and failure state to the
   server/cwd/action context; clears it when compare mode changes; and adds retry and dismiss UI.
   `changes-pane.spec.ts` covers pending, success, failure, retry, dismissal, and mode-change reset.
7. **Daemon client API.** `03f1a18ac` preserves `turnState` in `getCheckoutDiff()` and adds typed
   `listAgentTurns()` request/response handling with client tests.
8. **Capture scheduling.** `0fa1efcd5` adds distinct start and now lanes: starts use `high` git
   priority, keep the five-second deadline, and report `timeout_queued`, `timeout_running`, or
   `git_error`-style reasons. `81ac1a840` gives queued starts admission precedence and defers a
   pending now-capture so it cannot delay the start.
9. **Canceled end capture.** `d0ec73f0f` gives `completed`, `failed`, and `canceled` terminal turns
   asynchronous end captures bound to the snapshotted record ID. `abandoned` remains limited to
   restart, closure, and cancellation while the turn is still pending. Lifecycle tests cover the
   outcome matrix.
10. **Ref-name validation.** `3708870ef` validates `serverId` and other dynamic ref components at
    construction, including `.lock`, `..`, spaces, and control characters, with focused tests.
11. **Admission-window invariant.** `81ac1a840` rewrites the stale `agent-manager.ts` comment to
    describe the actual invariant and adds deterministic steer and replace tests for commands that
    arrive during start capture.
12. **Test hygiene.** `0fa1efcd5` and `81ac1a840` replace capture/service polling and real timers
    with injected deterministic adapters. `90dcbd278` schema-parses intercepted WebSocket
    envelopes in `changes-pane.spec.ts`; no parsed-JSON casts remain.
13. **Locales.** `3c16edaac` adds translations for the turn-diff controls to every non-English
    resource according to `docs/i18n.md`; `resources.test.ts` verifies resource parity.
14. **Module layout.** `a551abe05` moves the server modules and tests to
    `turn-diff/store.ts`, `turn-diff/lifecycle.ts`, and `turn-diff/baseline.ts`, retaining
    `turn-diff/capture.ts`, and updates all imports.
15. **Plan and durable docs.** `5595876e5` replaces `TURN-DIFF-PLAN.md` with the v3 decisions and
    branch inventory before implementation. `abfb352c1` updates the tree/ref store model and odb
    side effects in `docs/data-model.md`, the right-sidebar query-key boundary in
    `docs/architecture.md`, and Baseline terminology in `docs/glossary.md`. The three feature-flag
    COMPAT annotations use `2027-02-24`.

### Warm-capture measurement

The benchmark cloned this repository locally into `/tmp`, put the temporary `PASEO_HOME` beside
the clone, warmed the actual `captureWorktreeNow` path, then measured 25 sequential captures after
small tracked-file edits. The harness configured the git process policy to avoid measuring the
global rate limiter. The final result after the identity-query optimization was:

- minimum: 87.684209 ms
- median: 92.441375 ms
- p95: 96.117500 ms
- maximum: 96.497791 ms
- budget: **PASS** (p95 ≤ 100 ms)

The first isolated run exposed a real miss: 100.3502 ms minimum, 105.4314 ms median, 111.0857 ms
p95, and 330.873 ms maximum. That result prompted `2b8b8edca`; the benchmark was then repeated from
a fresh clone. The temporary benchmark and clone were removed after measurement.

### Verification

Every requested individual test file passed:

- `packages/server/src/server/turn-diff/capture.test.ts` — PASS (12 tests)
- `packages/server/src/utils/run-git-command.test.ts` — PASS (15 tests)
- `packages/server/src/server/turn-diff/store.test.ts` — PASS (6 tests)
- `packages/server/src/server/turn-diff/lifecycle.test.ts` — PASS (11 tests)
- `packages/server/src/server/turn-diff/baseline.test.ts` — PASS (4 tests)
- `packages/server/src/server/checkout-diff-manager.tree.test.ts` — PASS (1 test)
- `packages/server/src/server/workspace-git-service.tree.test.ts` — PASS (1 test)
- `packages/server/src/utils/checkout-git.tree.test.ts` — PASS (1 test)
- `packages/server/src/server/checkout-diff-manager.test.ts` — PASS (12 tests)
- `packages/server/src/server/session/checkout/checkout-session.turn-diff.test.ts` — PASS (2 tests)
- `packages/server/src/server/session/checkout/checkout-session.checkpoint.test.ts` — PASS (6 tests)
- `packages/server/src/server/session/checkout/checkout-session.test.ts` — PASS (38 tests)
- `packages/protocol/src/messages.wire-compat.test.ts` — PASS (13 tests)
- `packages/client/src/daemon-client.test.ts` — PASS (116 tests)
- `packages/server/src/server/daemon-e2e/turn-diffs.e2e.test.ts` — PASS (1 test)
- `packages/app/src/git/compare-mode.test.ts` — PASS (7 tests)
- `packages/app/src/review/store.test.ts` — PASS (16 tests)
- `packages/app/src/git/checkout-status-cache.test.ts` — PASS (12 tests)
- `packages/app/src/stores/workspace-layout-store.test.ts` — PASS (119 tests)
- `packages/app/src/i18n/resources.test.ts` — PASS (35 tests)

The temporary warm-capture benchmark also passed its one p95 assertion before removal. Playwright
was not run, as required. Final `npm run typecheck`, `npm run lint`, and `npm run format` all passed.

## Round 3 — client/protocol review (Codex), after fix commits `5595876e5..ca2702532`

All 8 app/protocol/client test files pass individually. Verified good: `DiffModeMenu` is the only
control with gated entries and reasons; turn empty/error states render (`diff-pane.tsx:477`, `:821`,
`:899`); query key carries mode/agent/turn (`query-keys.ts:24`); all 12 new i18n keys translated in
all nine locales; Playwright frames parsed through protocol schemas (`changes-pane.spec.ts:40`,
`:1976`); no raw DOM or forbidden pointer handlers; `listAgentTurns()` schema-typed and tested
(`daemon-client.ts:2921`); `getCheckoutDiff()` preserves `turnState` (`daemon-client.ts:3734`);
COMPAT dates consistent (`messages.ts:3479`); glossary Baseline in voice (`glossary.md:22`).

Protocol answer: old app parses every new daemon→app message (only optional fields added at
`messages.ts:4775`, `:4976`). Old daemon does NOT accept everything a new app sends — finding 2.

### Findings

1. **BLOCKER — infinite render loop on initial Changes render.** `review/store.ts:335` runs
   `resolveCompareSelection` inside a Zustand 5 selector; with no override `review/state.ts:126`
   allocates a new `{ kind }` object per snapshot read. React 19 requires stable `getSnapshot`
   results → "maximum update depth". Fix: select `state.diffModeOverrides[scopeKey]`, resolve outside
   the selector with stable singletons or `useMemo`; mounted regression test.
2. **BLOCKER — reconnect resends unsupported capture modes to an old daemon.**
   `daemon-client.ts:2443` resends every cached checkout-diff subscription; resubscribe at
   `daemon-client.ts:6038` runs before the app sees the missing flags. Select Latest turn, reconnect
   to a six-month-old daemon → `{ mode: "turn" }` rejected. Fix: capability-check at the client
   send/resubscribe boundary using `lastServerInfoMessage`; downgrade tests for `turn` and
   `checkpoint`.
3. **BLOCKER — whitespace or base-ref change silently drops the capture selection.**
   `use-working-diff.ts:108` builds `modeScopeKey` from the review-draft scope, which includes
   `baseRef` and `ignoreWhitespace` (`review/store.ts:100`). Select Latest turn, toggle Hide
   whitespace → no selection under the new key → panel shows derived Uncommitted/Committed. Fix: a
   selection scope keyed only by server, workspace (cwd fallback), and surface; preference-change
   tests; update the architecture row.
4. **MAJOR — compare schema is not a discriminated union; `agentId` optional for every mode**
   (`messages.ts:2046`), duplicated by hand in `daemon-client.ts:408` and `use-diff-query.ts:29`.
   `{ mode: "turn" }` passes validation without an agent. Fix: `z.discriminatedUnion("mode", …)`,
   `agentId` required on `turn`, legacy optional `baseRef` kept on existing modes; infer client/app
   types from the schema.
5. **MAJOR — Set baseline failure hidden behind `DiffTooLargeState`.** `diff-pane.tsx:899` renders
   the large-diff state before checking the action error created at `:362`. Fix: action failure
   takes precedence or renders outside the diff-content state machine; failure-while-large test.
6. **MAJOR — docs promise baseline cleanup that does not exist.** `TURN-DIFF-PLAN.md:166` and
   `data-model.md:516` say clear/retention/hard delete release baseline refs; `baseline.ts:36`
   exposes only init/read/replace. A baseline pinning an untracked secret survives archive and
   delete until replacement or bootstrap invalidation. Fix: implement the lifecycle or document the
   real one.
7. **MINOR — regression matrix incomplete.** Missing: `{ mode: "uncommitted", baseRef: "x" }` wire
   case (`messages.wire-compat.test.ts:285`); reconnect test covers only `base`
   (`daemon-client.test.ts:4234`); focus tests stop at browser (`workspace-layout-store.test.ts:292`)
   — file and terminal absent; query-key test does not distinguish pinned turns
   (`query-keys.test.ts:177`); no mounted feature-loss reset test.
8. **MINOR — v3 "branch file inventory" omits changed files** (`actions-store.ts`, `push-router.ts`,
   `workspace-layout-store.ts`, the spec, tests, docs). Fix: list them or define the section as an
   ownership map.
9. **MINOR — `use-working-diff.ts:100` subscribes to the whole `serverInfo` object** for two flags.
   Fix: select the two primitives.

VERDICT: REVISE (client/protocol half).

## Round 3 — server review (Grok), after fix commits `5595876e5..ca2702532`

All 14 server test files pass individually; typecheck and lint pass. Verified: `GIT_INDEX_FILE` /
`withCaptureIndex` gone; no `results/` or journal; `.git/index` copy is consistent (git renames the
index; the copy reads `index`, not `index.lock`; `add -A` restages anything one generation behind);
per-worktree serialization, now-capture sharing, start-over-queued-now, split-index flatten,
unmerged restage, and index-outside-worktree are all tested (`capture.test.ts`). Items 4, 8, 9, 10,
12, 14 resolved; 1, 3, 11 partial (below).

Warm capture p95 **FAIL**: 25 sequential `captureWorktreeNow` runs on a clone (4253 files): min
101.9, median 106.9, **p95 114.5 ms**, max 117.0. Profile of one run: `ls-files` gitignore
fingerprint 78 ms, `add -A` 33 ms, `write-tree` 20 ms, identity `rev-parse` 18 ms,
`core.excludesFile` 14 ms. Index reuse itself is real (`capture.test.ts:219-247`).

### Findings

1. **BLOCKER — live and terminal diffs share one manager target.** `buildTargetKey` is
   `(cwd, mode, startTreeOid, ignoreWhitespace)` and drops `targetTreeOid`
   (`checkout-diff-manager.ts:199-206`); `computeCheckoutDiffSnapshot` now-captures whenever
   `targetTreeOid` is missing (`:304-312`). `CheckoutDiffManager` is daemon-global. Phone and
   desktop both subscribe to Latest turn → two listeners on one live target. On completion A
   resubscribes with `targetTreeOid: endTree` (`checkout-session.ts:625-633`), `ensureTarget` returns
   the live object, A shows `turnState: completed` while files keep tracking the worktree. A no-op
   turn (start OID equals the previous end) collides History of N with Latest of N+1. Fix: key
   `(cwd, mode, startTreeOid, targetTreeOid ?? "now", ignoreWhitespace)`.
2. **MAJOR — failed start + successful end leaks an open record.** `createCaptureFailed` stores
   `gitCommonDir: cwd`, `worktreeRoot: cwd` (`lifecycle.ts:86-92`); a real capture's `gitCommonDir`
   is `$repo/.git`; `finishTurn` throws on identity mismatch (`store.ts:202-208`);
   `captureTerminalTree` releases the end ref and leaves `completedAt: null`
   (`lifecycle.ts:250-262`); retention skips open records (`store.ts:281`); restart rewrites to
   `abandoned`. The timeout=0 test hides it because the end capture also fails. Production: start
   times out in the git queue, turn completes, end capture succeeds → record never settles.
3. **MAJOR — warm p95 over budget:** `computeIgnoreFingerprint` runs
   `ls-files … ':(glob)**/.gitignore'` on every capture (`capture.ts:498-547,625`), 78 ms alone.
   Keep the fingerprint in memory per worktree and invalidate from known ignore paths.
4. **MINOR —** `checkout-git.tree.test.ts:9-59` proves only untracked-then-modified; add
   created-after and deleted-after.
5. **MINOR —** the 30-day half of `store.test.ts:205` never ages a record; only the 20-cap runs.
6. **MINOR —** bootstrap prunes `refs/paseo/<serverId>/turns` and `.../baselines/` only
   (`store.ts:316`, `baseline.ts:99-100`); orphans under the older `captures/` prefix stay in the
   user's repo. Sweep `refs/paseo/<serverId>` and keep only refs a current record names.

`steerOrReplaceActiveTurn` in the capture window returns `{ status: "inactive" }`
(`agent-manager.ts:2480-2483`) because `activeForegroundTurnId` is still null: it neither steers nor
replaces; a caller that treats `inactive` as "start a turn" then throws "already has an active run".
`replaceAgentRun` works. The test at `lifecycle.test.ts:326-378` exercises the two primitives, not
the combined API, and the comment's "normal busy-run policy" claim does not hold for it.

Per-refresh cost: one now-capture (~107 ms median here) plus tree-to-tree; changed blobs land in the
odb; the 150 ms debounce coalesces bursts but does not cap a steady save every 200 ms; an in-flight
now-capture still delays the next start capture.

VERDICT: REVISE (server half).

## Round 3 — consolidation (Claude, coordinator)

Both halves REVISE. No reviewer disputes the round-2 design; every finding is an implementation
defect or a test gap. Decisions:

- Baselines need a lifecycle. Add `checkout.checkpoint.clear.request/response` and a Clear
  baseline action under the existing unreleased `checkoutCheckpoints` flag. Documented rule:
  replacement, clear, or bootstrap reconciliation release a baseline; archive and hard delete do not.
- `steerOrReplaceActiveTurn` must honor the capture window: a pending foreground run is busy, so the
  combined API replaces (what `replaceAgentRun` already does) instead of returning `inactive`.
- "Mounted regression test" for the selector means a pure referential-stability test
  (`selector(state) === selector(state)`), since `docs/testing.md` forbids component mounting; the
  Playwright spec covers the real initial render in CI.
- Warm budget stays ≤ 100 ms p95 measured on the actual `captureWorktreeNow` path.

### Required changes for the round-3 fix (ranked)

1. [blocker] Manager target key `(cwd, mode, startTreeOid, targetTreeOid ?? "now", ignoreWhitespace)`;
   test two subscribers where one completes.
2. [blocker] Review-store selector returns a referentially stable selection; resolve outside the
   selector; stability test.
3. [blocker] Client resubscribe/send boundary drops capture-mode subscriptions the current
   `server_info` does not support; downgrade tests for `turn` and `checkpoint`.
4. [blocker] Compare-selection scope keyed by server + workspace (cwd fallback) + surface only;
   preference-change tests; architecture row updated.
5. [major] Failed-start records carry resolved identity when known; `startTree === null` finishes
   without an end capture and without the identity check; production-ordering test (queued start
   timeout → turn completes → end capture succeeds → record settles).
6. [major] Ignore fingerprint cached per worktree and invalidated from known ignore paths; cache
   worktree identity; re-measure 25 runs, p95 ≤ 100 ms.
7. [major] `steerOrReplaceActiveTurn` replaces during the capture window; test via the combined API;
   confirm the app's send-while-busy path.
8. [major] `CheckoutDiffCompareSchema` → `z.discriminatedUnion("mode")`, `agentId` required on
   `turn`, optional `baseRef` kept on `uncommitted`/`base`; delete hand-written duplicates
   (`daemon-client.ts:408`, `use-diff-query.ts:29`) in favor of `z.infer`; wire-compat test for
   `{ mode: "uncommitted", baseRef: "x" }`; regenerate zod-aot.
9. [major] Set baseline failure renders above `DiffTooLargeState`; failure-while-large test.
10. [major] Baseline clear RPC + action + release, per the decision above; docs updated.
11. [minor] Bootstrap sweeps all of `refs/paseo/<serverId>/`, keeping only refs named by current
    records or the baseline.
12. [minor] Tests: created-after and deleted-after tree-to-tree; 30-day aging; file and terminal
    focused-tab binding; pinned-turn query-key differentiation; feature-loss reset.
13. [minor] `use-working-diff.ts` selects the two flag primitives, not `serverInfo`.
14. [docs] Plan v3: inventory section becomes an ownership map or lists every changed file;
    baseline lifecycle text; `data-model.md` baseline text.

## Round 3 — response (Codex fixer)

All 14 required changes are implemented. No item needed pushback.

1. `b4b6431c9` adds `targetTreeOid ?? "now"` to the manager target key without using an
   ephemeral now-tree OID. `checkout-diff-manager.tree.test.ts` proves two live listeners share a
   target, then a terminal resubscription gets a distinct fixed-tree target and never now-captures.
2. `5a999ae01` makes the Zustand selector read only the raw override, resolves outside the selector,
   and uses singleton derived git selections. `review/store.test.ts` checks repeated reads and an
   unrelated draft update preserve the selected reference.
3. `4f661655f` checks `lastServerInfoMessage` at both subscribe and reconnect boundaries. Unsupported
   turn/checkpoint subscriptions fail before an outbound send; reconnect drops cached unsupported
   subscriptions. `daemon-client.test.ts` covers both downgrade paths.
4. `5a999ae01` adds `buildCompareSelectionScopeKey`, keyed by server, workspace id (cwd fallback),
   and surface only. Tests keep Latest turn selected across whitespace and base-ref changes.
   `1c9f45896` updates the right-sidebar ownership row in `docs/architecture.md`.
5. `02a736002` carries the resolved worktree identity into failed starts. A record with no start
   tree settles directly with `completedAt`, no end capture, and no identity check. The lifecycle
   test follows queued start timeout → prompt start → completion and proves retention removes the
   terminal `captureFailed` record.
6. `4d2bf7b63` caches worktree identity and the known ignore-path set per worktree. Warm checks stat
   known `.gitignore` paths, `info/exclude`, and `core.excludesFile`; verbose `add -A` output and
   missing known paths trigger rediscovery. Tests cover reuse, new/removed ignore files, and
   concurrent identity resolution.
7. `ad51ef6bd` treats `runs.hasRun(agentId)` as busy while foreground capture admission is pending,
   so `steerOrReplaceActiveTurn` replaces through the combined API. The app path is
   `dispatchComposerAgentMessage(... activeTurnBehavior: "steer")`; `agent-prompt.ts` routes it to
   `steerOrReplaceActiveTurn`, so the capture window cannot fall through to a second start.
8. `4f661655f` changes `CheckoutDiffCompareSchema` to a discriminated union, requires turn
   `agentId`, preserves optional uncommitted/base `baseRef`, and derives the client type with
   `z.infer`. `5a999ae01` derives the app query type from the same schema. Wire tests retain the
   legacy uncommitted payload and reject a turn without `agentId`; zod-aot regeneration ran through
   build/typecheck.
9. `0494d69df` renders the retry/dismiss action failure before `DiffTooLargeState`. The browser spec
   covers a failed Set baseline while a large Latest-turn diff is active.
10. `afc711329` adds and registers `checkout.checkpoint.clear.request/response`, the session handler,
    ref release after record removal, the client method, and protocol/server/client tests.
    `0494d69df` adds the gated Clear baseline menu action, pending state, retry/dismiss failure,
    derived-mode reset, and all nine locale translations. `1c9f45896` documents the lifecycle and
    wire inventory.
11. `488c9dd89` replaces prefix-specific pruning with one sweep of
    `refs/paseo/<serverId>/`, retaining only refs named by current turn or baseline records. Tests
    cover old `captures/`, future prefixes, preserved live refs, and another server's namespace.
12. `9b8300198` covers created-after, deleted-after, and modified tree-to-tree files.
    `488c9dd89` adds a genuinely 30-day-aged retention record. `5a999ae01` adds file/terminal focus,
    pinned-turn query-key, and feature-loss reset coverage.
13. `5a999ae01` replaces the whole-`serverInfo` subscription in `use-working-diff.ts` with separate
    primitive `checkoutCheckpoints` and `turnDiffs` selectors.
14. `1c9f45896` defines the plan section as an ownership map, corrects the manager key and compare
    schema, adds the clear RPC, and states the baseline lifecycle in `TURN-DIFF-PLAN.md` and
    `docs/data-model.md`: replacement, explicit clear, and bootstrap reconciliation release;
    archive and hard delete do not.

### Warm capture measurement

Measured the real `captureWorktreeNow` path on a `git clone --no-hardlinks` of this repository under
`/tmp`, after one warm-up and with a small tracked edit before each of 25 sequential captures:

- min: 47.851 ms
- median: 52.317 ms
- p95: 62.246 ms
- max: 106.242 ms

The p95 is below the 100 ms budget. The scratch clone was removed and its path verified absent.

### Verification

Every changed Vitest file ran individually with `--bail=1` and redirected output:

- `packages/server/src/server/checkout-diff-manager.tree.test.ts` — PASS (2)
- `packages/server/src/server/turn-diff/lifecycle.test.ts` — PASS (12)
- `packages/server/src/server/turn-diff/capture.test.ts` — PASS (12)
- `packages/server/src/server/turn-diff/baseline.test.ts` — PASS (5)
- `packages/server/src/server/turn-diff/store.test.ts` — PASS (6)
- `packages/server/src/utils/checkout-git.tree.test.ts` — PASS (1)
- `packages/server/src/server/session/checkout/checkout-session.checkpoint.test.ts` — PASS (7)
- `packages/client/src/daemon-client.test.ts` — PASS (121)
- `packages/protocol/src/messages.wire-compat.test.ts` — PASS (14)
- `packages/app/src/review/store.test.ts` — PASS (20)
- `packages/app/src/git/compare-mode.test.ts` — PASS (7)
- `packages/app/src/git/query-keys.test.ts` — PASS (5)
- `packages/app/src/stores/workspace-layout-store.test.ts` — PASS (121)
- `packages/app/src/git/actions-store.test.ts` — PASS (14)
- `packages/app/src/i18n/resources.test.ts` — PASS (35)
- `packages/server/src/server/daemon-e2e/turn-diffs.e2e.test.ts` — PASS (1)

The final required daemon E2E and wire-compat files both passed. Playwright was not run, as
required; `packages/app/e2e/browser/changes-pane.spec.ts` compiles through the repository
typecheck. Final `npm run typecheck`, `npm run lint`, and `npm run format` passed. No
`PASEO_GIT_*` variables were set, the main daemon and `.dev/paseo-home` were untouched, and nothing
was pushed.

## Round 4 — client/protocol review (Codex), after fix commits `b4b6431c9..88b7be4e3`

All 9 app/protocol/client test files pass individually. Round-3 items 2, 3 (subscriptions), 4, 9,
12, 13 verified resolved with `path:line`; 8, 10-client, 14 partial (below). Old app parses every
new daemon→app message. Old daemon does NOT accept everything the new app sends: finding 1.

### Findings

1. **BLOCKER — capture RPC methods cross a downgrade without their flags.** `listAgentTurns`,
   `createCheckoutCheckpoint`, `clearCheckoutCheckpoint` (`daemon-client.ts:2927`, `:3931`, `:3944`)
   send without checking `turnDiffHistory` / `checkoutCheckpoints`. Calls made while `connecting`
   are queued (`:1612`); on hello the client records the downgraded features and flushes the queue
   (`:6091`) before notifying app listeners (`:6107`). Reconnect to an older host and press Set/Clear
   baseline during `connecting` → unknown inbound message at the old daemon. Fix: tag queued feature
   RPCs with their capability and revalidate against the current hello before flush; direct-send
   guard on all three; connected-without-flag and queued-downgrade tests for each.
2. **BLOCKER — replacing or clearing a baseline leaves Changes on the old baseline tree.** The app
   reads `status.checkpointBaseline` but its tree OID is in neither `diffCompare` nor the
   query/subscription key (`use-working-diff.ts:180`, `:201`, `query-keys.ts:24`). Set baseline
   again while in `checkpoint` mode rewrites the same selection → no resubscribe → A→worktree keeps
   rendering instead of B→worktree. Clear resets only the invoking surface (`diff-pane.tsx:346`,
   `:377`); another surface stays in checkpoint mode. Fix: include the baseline tree OID in
   checkpoint query/subscription identity; reset every checkpoint selection for the checkout when
   status reports no baseline; replacement-while-selected and two-surface clear tests; fix the
   architecture row's sharing claim.
3. **MAJOR — turn empty-state copy lies under whitespace filtering.** `diff-pane.tsx:945` returns
   "No changes yet" / "This turn didn't change files" before checking `hideWhitespace`. Fix: keep
   "No turns yet" precedence, then the whitespace-hidden copy, then turn copy; active and completed
   whitespace-only tests.
4. **MINOR —** `push-router.ts:39`, `:701` keep the pre-discriminated compare type (`agentId`
   optional on `turn`); a malformed route reaches `compare.agentId.trim()` (`daemon-client.ts:3731`).
   Fix: protocol-inferred type; `CheckoutDiffCompareSchema.safeParse()` on metadata.
5. **MINOR —** feature-loss reset (`use-working-diff.ts:139`) and action-context clearing
   (`diff-pane.tsx:331`) are state transforms in effects (`coding-standards.md:86`). Fix: reset at
   the server-info data boundary; key the action error by context.
6. **MINOR —** Clear baseline has no dismiss-path test (`changes-pane.spec.ts:1654`, `:1691`);
   `actions-store.test.ts:198` uses `as unknown as` for the client seam.
7. **MINOR —** `TURN-DIFF-PLAN.md:169` lists `diff-pane.ts`; the file is `diff-pane.tsx`.

VERDICT: REVISE (client/protocol half).

## Round 4 — server review (Grok), after fix commits `b4b6431c9..88b7be4e3`

All 14 server test files pass individually; typecheck and lint pass. Warm `captureWorktreeNow` on a
clone, 25 runs: min 42.9, median 45.3, **p95 47.8 ms**, max 49.0 — budget PASS. Every round-3 server
item verified resolved with `path:line`: target key (`checkout-diff-manager.ts:199-206`, two-target
test `checkout-diff-manager.tree.test.ts:118-205`); failed-start identity and `startTree === null`
settlement (`lifecycle.ts:87-105`, `:235-242`; production-ordering test `lifecycle.test.ts:420-477`);
cached ignore paths and identity (`capture.ts:110-111`, `:406-431`, `:622-642`), with the nested
`.gitignore`-added-later case constructed by the reviewer and honored via `add -A --verbose`
detection + reseed (`capture.ts:753-780`); `steerOrReplaceActiveTurn` replaces during the capture
window (`agent-manager.ts:2479-2486`; combined-API test `lifecycle.test.ts:332-383`; the app path
`agent-prompt.ts:49-61, 107-113` cannot reach "already has an active run"); discriminated union
rejected at the inbound boundary (`websocket-server.ts:2211-2221`) and again in the session
(`checkout-session.ts:581-647`); clear ordering record-then-ref with bootstrap sweep covering the
crash between (`checkout-session.ts:403-411`, `baseline.ts:78-84`, `baseline.test.ts:141-154`);
namespace sweep keeps only referenced refs and never touches another server id
(`capture.ts:521-534`, `bootstrap.ts:925-932`, `store.test.ts:144-173`); `A`/`D` tree tests and real
30-day aging (`checkout-git.tree.test.ts:42-75`, `store.test.ts:248-287`). Regressions checked and
holding: archive does not delete; hard delete removes records and refs; restart abandons; end
capture binds by `agentId + providerTurnId`; now-capture sharing; start-before-now; `high`
priority; failure reasons; ref validation.

Minors: (1) warm ignore invalidation stats the previously resolved `core.excludesFile` path, so
changing that config to a different file does not reseed (`capture.ts:598-616` vs `:622-642`);
(2) no committed test for a nested `.gitignore` added after the cached path list (root case is
tested at `capture.test.ts:189-229`; nested lives only in `add --verbose` parsing, `:644-667`).

VERDICT: APPROVE (server half).

## Round 4 — consolidation (Claude, coordinator)

Server half approved. Client half has two blockers that are both "identity missing from a
boundary": RPC methods not gated where subscriptions are, and the baseline tree absent from the
checkpoint subscription identity. Decisions:

- Selection resets (feature loss, no-baseline) happen at the data boundary where `server_info` and
  checkout status enter the app, the way `expireStaleDiffModeOverridesInState` already works — not
  in render effects. That resolves client minor 5 together with blocker 2.
- The two server minors ride along because they are cheap and touch only `capture.ts` and its test.

### Required changes for the round-4 fix (ranked)

1. [blocker] `createCheckoutCheckpoint`, `clearCheckoutCheckpoint`, `listAgentTurns` check their
   flag at direct send; RPCs queued while `connecting` carry their required capability and are
   revalidated against the current hello before flush, failing with the same typed unsupported
   error the subscriptions use. Tests: connected-without-flag and queued-downgrade for all three.
2. [blocker] Checkpoint subscription identity includes the baseline tree OID from
   `status.checkpointBaseline` in `diffCompare` and the query key, so replacement resubscribes;
   when status reports no baseline, every `checkpoint` selection for that `(serverId, cwd)` resets
   at the status data boundary. Tests: replacement-while-selected; clear from a second surface.
   Fix the architecture row's sharing claim.
3. [major] Turn empty-state precedence: no turns → whitespace-hidden copy → active/completed copy;
   active and completed whitespace-only tests.
4. [minor] `push-router.ts` uses the protocol-inferred compare type and
   `CheckoutDiffCompareSchema.safeParse()` on route metadata.
5. [minor] Feature-loss reset and action-context clearing leave `useEffect` (data boundary; keyed
   action error).
6. [minor] Failed-clear dismissal Playwright case; typed client seam in `actions-store.test.ts`.
7. [minor] Plan ownership map lists `diff-pane.tsx`.
8. [minor, server] Ignore fingerprint includes the current `core.excludesFile` config value so a
   changed setting reseeds.
9. [minor, server] Committed test: nested `.gitignore` added after the cached path list is honored
   on the next capture.

## Round 4 — response (Codex fixer)

All nine required changes are implemented. There is no pushback.

1. `68bb2c917` gates `listAgentTurns`, `createCheckoutCheckpoint`, and
   `clearCheckoutCheckpoint` in `packages/client/src/daemon-client.ts`. Pending sends carry their
   required feature, and the hello flush rejects downgraded requests with
   `UnsupportedDaemonFeatureError` before writing to the socket. `daemon-client.test.ts` covers
   connected flag loss and queued downgrade for all three RPCs.
2. `b13515a27` carries `checkpointBaseline.treeOid` through the checkpoint compare and query route
   identity in `messages.ts`, `compare-mode.ts`, `use-working-diff.ts`, `use-diff-query.ts`,
   `query-keys.ts`, and `push-router.ts`. `daemon-client.ts` strips the local identity field before
   the wire request, leaving the daemon to resolve the current baseline. Checkout status fetches
   and pushes reset every checkpoint selection for the same `(serverId, cwd)` when the baseline is
   absent. The compare, query-key, push-router, status-cache, review-store, wire, and client tests
   cover replacement, resubscription, two-surface clear, and store-level reset. The Git diff row in
   `docs/architecture.md` now includes `checkpointTreeOid` in its sharing identity.
3. `9dc508132` changes `diff-pane.tsx` empty-state precedence to no turns, hidden whitespace, then
   active/completed turn copy. `changes-pane.spec.ts` adds active and completed whitespace-hidden
   cases while retaining the unfiltered active and completed cases.
4. `b13515a27` replaces the local push-router compare shape with protocol-inferred
   `CheckoutDiffCompare` and parses route metadata through
   `CheckoutDiffCompareSchema.safeParse()`. `push-router.test.ts` proves malformed turn metadata is
   ignored before subscription setup.
5. `b13515a27` moves unsupported capture-selection resets to
   `session-store.ts:updateSessionServerInfo`; `use-working-diff.ts` no longer performs the reset in
   an effect. `9dc508132` removes the action-error clearing effect from `diff-pane.tsx` and keys
   errors by server, checkout, compare mode, and action.
6. `9dc508132` adds the failed-clear dismissal case to `changes-pane.spec.ts`. `932cd9a1f` replaces
   every `as unknown as` client fixture in `actions-store.test.ts` with a real typed `DaemonClient`
   and method-level Vitest spies.
7. `9095908f2` corrects the ownership map in `TURN-DIFF-PLAN.md` to list `diff-pane.tsx`. Every
   other path in the map was checked and exists.
8. `938ba3e5e` re-reads `core.excludesFile` once per capture in `capture.ts`, includes the current
   config value in the ignore fingerprint, and rediscovers ignore paths when it changes.
   `capture.test.ts` switches between two configured excludes files and verifies reseeding.
9. `938ba3e5e` adds the committed nested `.gitignore` regression test. It warms the persistent
   capture index with a nested untracked file, adds the nested ignore file, then verifies the next
   tree includes `.gitignore` and excludes the newly ignored file.

### Verification

Final individual Vitest runs, all with `--bail=1` and redirected output:

- `packages/protocol/src/messages.wire-compat.test.ts` — PASS (14)
- `packages/client/src/daemon-client.test.ts` — PASS (128)
- `packages/app/src/data/push-router.test.ts` — PASS (10)
- `packages/app/src/git/checkout-status-cache.test.ts` — PASS (14)
- `packages/app/src/git/compare-mode.test.ts` — PASS (8)
- `packages/app/src/git/query-keys.test.ts` — PASS (6)
- `packages/app/src/review/store.test.ts` — PASS (21)
- `packages/app/src/git/actions-store.test.ts` — PASS (14)
- `packages/server/src/server/turn-diff/capture.test.ts` — PASS (14)
- `packages/server/src/server/daemon-e2e/turn-diffs.e2e.test.ts` — PASS (1)

`packages/app/src/stores/session-store.test.ts` also passed (23) during the server-info-boundary
work. Its first run exposed AsyncStorage errors from no-op persisted-store writes in the Node test
environment; the boundary functions now preserve state identity and skip `setState` when no
selection changes, and the rerun passed without unhandled errors.

`npm run build:client`, `npm run build:server`, final `npm run typecheck`, final `npm run lint`, and
`npm run format` passed. Two interim typechecks found the push-router discriminated-union access and
one nullable action-error access; both were corrected before commit and all later typechecks
passed. Playwright was not run; the changed `changes-pane.spec.ts` compiles through typecheck. No
`PASEO_GIT_*` variables were set, the daemon and `.dev/paseo-home` were untouched, and nothing was
pushed.

## Round 5 — client/protocol review (Codex), after fix commits `68bb2c917..08590a20b`

Grok's round-5 run died twice on a provider quota error (`resource_exhausted`) before producing
output; Codex's review decides the round. All 10 test files pass individually; typecheck and lint
pass. Round-4 items 1, 3, 4, 6, 7, 8, 9 verified resolved with `path:line`; 2 and 5 fail on the
findings below. Protocol answer: yes in both directions, including RPCs queued across a reconnect
(`daemon-client.ts:1625`, `:1673`, `:2484`); existing daemon→app messages gain only optional fields
(`messages.ts:4798`, `:5009`).

### Findings

1. **BLOCKER — the checkpoint tree in the query key does not bind the returned diff.**
   `CheckoutDiffCompareSchema` declares `treeOid` on the checkpoint branch (`messages.ts:2057`) and
   the app keys on it (`compare-mode.ts:62`, `query-keys.ts:34`), but `DaemonClient` strips it from
   the outgoing request (`daemon-client.ts:3771`, asserted by `daemon-client.test.ts:3708`) and the
   daemon resolves the baseline current at handling time (`checkout-session.ts:758`, `:776`). Status
   reports A, the app subscribes under key A, another surface replaces A with B before the daemon
   handles it → B's diff is delivered and cached under key A.
2. **MAJOR — a transient checkout-status error clears valid checkpoint selections.**
   `checkout-status-cache.ts:24`, `:33` reset on every payload lacking `checkpointBaseline`; a
   temporary `getSnapshot()` failure yields `isGit: false`, non-null `error`, no baseline
   (`checkout-session.ts:294`). Tests cover only authoritative presence/absence
   (`checkout-status-cache.test.ts:269`, `:287`). Fix: reset only when `payload.error === null`.
3. **MAJOR — baseline action failures reappear after switching away and back.** The error is
   retained and hidden by context string (`diff-pane.tsx:322`, `:327`, `:399`); returning to the
   original mode recreates the key and resurrects "Couldn't set baseline". The spec never switches
   back (`changes-pane.spec.ts:1718`).
4. **MINOR —** `TURN-DIFF-PLAN.md:121` query-key inventory omits `checkpointTreeOid`
   (`query-keys.ts:32`, `architecture.md:341`).

VERDICT: REVISE.

## Round 5 — consolidation (Claude, coordinator)

Decision for finding 1: the cache key names a tree, so the daemon diffs that tree. A `checkpoint`
compare that carries `treeOid` is honored as the base tree after verifying the object exists
(`git cat-file -e <oid>^{tree}`); a missing object is a checkout error. A `checkpoint` compare
without `treeOid` resolves the current baseline as today. The update payload echoes the resolved
base tree in an optional field so the client can drop a mismatched update. No new error codes.

### Required changes for the round-5 fix (ranked)

1. [blocker] `DaemonClient` sends `treeOid` on checkpoint compares; the daemon uses a supplied
   `treeOid` as the base tree after verifying it exists, else the current baseline; the diff-manager
   target key already carries `startTreeOid`; the update/response payload echoes the resolved base
   tree (optional field); the client ignores updates whose echoed tree differs from its key. Tests:
   replacement-during-subscribe race at the session layer; client drops a mismatched update;
   wire-compat for the echoed field.
2. [major] Reset checkpoint selections only when `payload.error === null` and there is no baseline;
   fetch and push tests proving an error payload preserves selections.
3. [major] Action failure is cleared on any compare-mode transition (generation identity or
   ownership by context), and the spec switches away and back asserting it stays gone.
4. [minor] Plan query-key inventory includes `checkpointTreeOid`; wire inventory names the echoed
   field.

## Round 5 — response (Codex fixer)

All four required changes are implemented. There is no pushback.

1. `db35570f3` binds checkpoint subscriptions to the requested tree. `daemon-client.ts` preserves
   `treeOid`; `checkout-session.ts` verifies it with `git cat-file -e <oid>^{tree}` in the Git
   common directory under the read-only environment, then uses it as `startTreeOid`. With no
   request tree, the session still reads the current baseline. The protocol adds optional
   `baseTreeOid` to existing checkout-diff responses and updates. Checkpoint and turn snapshots
   echo the resolved start tree, and `push-router.ts` drops an explicit checkpoint-tree mismatch.
   Tests cover the replacement race, a missing requested tree, turn echoes, client transmission,
   wire parsing, and app-cache rejection.
2. `bf35e325c` changes `checkout-status-cache.ts` to reset checkpoint selections only when status
   has no error and no baseline. `checkout-status-cache.test.ts` covers error payloads through both
   fetch and push paths while retaining the authoritative-absence coverage.
3. `00ccd99a7` gives each baseline action context a new owner identity. A compare-mode transition
   replaces the owner, so returning to the old mode cannot recover its failure. In-flight failures
   also check the current owner before publishing. `changes-pane.spec.ts` now switches away and
   back and confirms the failure stays gone. No unit test was added because the state remains in a
   React hook; repository rules prohibit mounting it in Vitest. Playwright was not run.
4. `d1d19a89d` updates `TURN-DIFF-PLAN.md`. The query key now includes
   `checkpointTreeOid`. The wire inventory describes checkpoint `treeOid` verification and fallback
   semantics plus the optional `baseTreeOid` echo.

Final individual Vitest runs, all with `--bail=1` and redirected output:

- `packages/protocol/src/messages.wire-compat.test.ts` — PASS (14)
- `packages/client/src/daemon-client.test.ts` — PASS (128)
- `packages/server/src/server/session/checkout/checkout-session.checkpoint.test.ts` — PASS (9)
- `packages/server/src/server/session/checkout/checkout-session.turn-diff.test.ts` — PASS (2)
- `packages/app/src/data/push-router.test.ts` — PASS (11)
- `packages/app/src/git/checkout-status-cache.test.ts` — PASS (16)
- `packages/server/src/server/daemon-e2e/turn-diffs.e2e.test.ts` — PASS (1)

The wire and status tests first failed in their intended red state. One initial session assertion
omitted the parsed diff header; the corrected exact assertion passed. Declaration rebuild first
found an over-wide internal compare type, and lint found a nested test expression. Both were
corrected before commit. `npm run build:server`, final `npm run typecheck`, final `npm run lint`, and
final `npm run format` passed. The changed Playwright spec compiles through typecheck. No
`PASEO_GIT_*` variables were set, the daemon and `.dev/paseo-home` were untouched, and nothing was
pushed.

## Round 6 — closing review (Grok), after fix commits `db35570f3..40c1ce9aa`

All 11 test files pass individually; typecheck and lint pass. Every round-5 item verified with
`path:line`: `treeOid` sent only on checkpoint compares (`daemon-client.ts:3771`, `:3779`); daemon
verifies with `cat-file -e <oid>^{tree}` under the read-only env in the common dir and uses the
supplied tree, falling back to the current baseline only when omitted (`checkout-session.ts:785`,
`:798`); a missing object is the existing `UNKNOWN` checkout error; optional `baseTreeOid` echoed on
responses and updates for checkpoint and turn (`:607`, `:618`, `:629`, `:694`); the app drops a
mismatched echo (`push-router.ts:511`) and never drops the legitimate first post-replacement update;
race, drop, transmission, and wire tests present (`checkout-session.checkpoint.test.ts:198`,
`push-router.test.ts:406`, `daemon-client.test.ts:3708`, `messages.wire-compat.test.ts:355`); status
reset only when `error === null` with fetch- and push-path preservation tests
(`checkout-status-cache.ts:33`, tests `:132`, `:304`); action failure owned by a per-transition
`actionOwner` with no `useEffect` in `diff-pane.tsx` (`:332`, `:356`, `:409`); plan inventories
updated (`TURN-DIFF-PLAN.md:124`, `:137`). Protocol: yes in both directions, including queued RPCs.

Minor: `changes-pane.spec.ts:1718` clicks `changes-diff-mode-base` on the way back without
asserting the trigger started as Committed; correct for today's clean fixture, fragile if the
fixture later opens dirty.

VERDICT: APPROVE (client/protocol half). No required changes.

## Closing consolidation (Claude, coordinator)

Server half: APPROVE (round 4). Client/protocol half: APPROVE (round 6). Loop closed.

Six rounds: round 1 fixed the design (tree-to-tree diffs, the subscription as the one transport,
one compare axis); round 2 replaced frozen results and the journal with start/end refs and a warm
copy-seeded capture index; rounds 3–5 were implementation defects and test gaps only, each round
narrower than the last. Every finding was either fixed or refuted with `path:line` evidence.

Left as recorded, not required:

- `changes-pane.spec.ts:1718` — assert the starting mode before the away-and-back check.
- Two pre-existing internal-state casts in `daemon-client.test.ts:4449`, `:5046` (not from this
  branch).
- Commit hygiene in the pre-review commits `e50f3d95b`→`aa27266ba` and `d898b58fb`→`aa27266ba`
  (history not rewritten).
- Playwright was never run locally by design; CI owns the browser suite.
- A replaced baseline's tree stays diffable until the user's Git prunes it; the client resubscribes
  on the next status carrying the new baseline.

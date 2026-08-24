# Turn Diffs — Design Plan v2 (post-review consensus)

Conductor-style compare modes for the Changes view: see what changed since a
baseline you set, or during an agent's latest turn. v1 of this plan was
adversarially reviewed by four independent agents (daemon, client, protocol,
and a cold cross-cutting review); all four returned REVISE with convergent
findings. This version is the consensus. Resolved decisions are stated as
decisions; v1's open questions are gone.

## Corrected core mechanism

A **capture** records the worktree state as a git tree object without touching
the real index, worktree, HEAD, or stash:

1. alternate index file (under `$PASEO_HOME`, per-repo, reused across captures
   so later captures are stat-cheap; first capture pays the full hash walk)
2. `GIT_INDEX_FILE=<alt> git read-tree --empty && git read-tree HEAD` (skip
   read-tree HEAD for unborn repos), then `git add -A`, then `git write-tree`
3. pin the tree with a ref `refs/paseo/<serverId>/…` only while it must
   survive gc (active turn, manual baseline); release refs as soon as the
   frozen result exists
4. guardrails: bounded capture timeout (5s initial), fail-open (the prompt
   always runs; the turn is marked `captureFailed`, the UI says "turn diff
   unavailable"), normal git-scheduler priority, per-worktree mutex keyed by
   worktree identity

**Diffing against a capture MUST use the alternate index.** `git diff <tree>`
with the real index reports files that were untracked at capture time as
deleted (v1's correctness bug — the tracked/deleted status wins in the
existing dedup at `checkout-git.ts:575`). All index-sensitive commands
(`diff`, `ls-files`) run with `GIT_INDEX_FILE` pointing at the materialized
capture index. Capture identity (tree OID) joins the diff-manager target key
and `WorkspaceGitService` cache key — today those keys are only
cwd+mode+baseRef+whitespace.

**Captures are best-effort samples, not atomic snapshots.** Another writer can
race `git add -A`. We record `captureStartedAt`/`captureCompletedAt` and never
claim attribution ("what changed in this interval," never "what the agent
changed").

**Privacy note (accepted, documented):** a capture hashes untracked
non-ignored files (potentially secrets) into the repo's object database.
Mitigation: refs are short-lived (released at turn end), we never run `git gc`,
and the frozen result stored in `$PASEO_HOME` is a rendered diff, not file
contents beyond the diff text. This is stated in the store's data-model.md
section.

## One transport: the existing checkout-diff subscription

All live viewing extends `subscribe_checkout_diff_request`'s compare (today
`mode ∈ {uncommitted, base}`):

- `{ mode: "checkpoint" }` — manual baseline tree → now
- `{ mode: "turn", agentId, turnId? }` — turn start tree → now (active turn);
  omitted turnId = the agent's latest turn

Rationale (unanimous): the subscription already owns watching, debounce,
fingerprint dedup, and force-refresh; `agent_stream` is _selectively
delivered_ (only for viewed agents), so a one-shot + client-refetch design has
no reliable trigger. The daemon's turn lifecycle calls
`scheduleRefreshForCwd` on turn transitions so subscribers snap to the frozen
result when a turn ends. New app → old daemon hard-rejects unknown enum values
(`rpc_error`, not soft-ignore), so the client NEVER sends a new mode without
the capability flag (below).

**Completed turns are frozen at terminal.** When a turn ends, the daemon
renders the final `ParsedDiffFile[]` once (start tree vs post-terminal
capture-free worktree read via the alternate index), persists it under
`$PASEO_HOME`, and releases the start ref. History needs no live worktree and
survives workspace archive. Tradeoffs accepted: frozen whitespace setting; no
restore/rewind from an end tree (out of scope, matching display-only intent).

## Turn identity and lifecycle integration

- Daemon-generated `turnRecordId` (uuid) is the durable identity; the
  provider's `turnId` is metadata bound when `startTurn()` returns.
- Start capture COMPLETES before `session.startTurn()` is invoked (staged
  provider events demonstrably precede turn_started; capture-on-event loses
  early edits). Fail-open on timeout.
- End rendering hooks terminal processing by snapshotting the turn identity
  synchronously (the existing code clears `activeTurnId` immediately at
  `agent-manager.ts:2362`; there is no hook where v1 imagined one) and
  renders asynchronously; sub-second post-terminal edits may leak in, which
  the no-attribution semantics absorb. Closure (`prepareAgentForClosure`) and
  pending-turn cancellation mark the record `abandoned`.
- After a daemon restart, in-flight records become `abandoned` — never
  silently completed. Records store `gitCommonDir` (not just cwd) so cleanup
  works after worktree removal.
- Crash consistency across the JSON-store/git-ref boundary uses a small
  journal (phase, refname, tree OID, record id, gitCommonDir) written before
  crossing the boundary; bootstrap reconciles only `refs/paseo/<serverId>/…`
  against the record store. Follows the compound-transaction precedent in
  data-model.md.
- Scope: foreground canonical turns. Steers join the active turn; out-of-band
  and autonomous turns are not captured.
- Retention: frozen diff records capped per agent (20) and by age (30 days);
  refs exist only for active turns + the manual baseline. Records are kept on
  agent/workspace archive (history stays readable), deleted on agent hard
  delete via the existing deletion path.

## Module shape (no `-Manager` class)

`packages/server/src/server/turn-diff/` directory module:

- `capture.ts` — alternate-index capture; returns tree OID; owns guardrails
- `turn-diff-store.ts` — records + frozen diffs + journal, atomic JSON per
  data-model.md store rules; a section is added to data-model.md
- `turn-diff-service.ts` — lifecycle hooks (turn start/terminal/closure),
  retention, `scheduleRefreshForCwd` nudges; injected into `AgentManager`
- checkout-git.ts changes: diff functions accept an optional capture context
  (tree OID + alternate index path) instead of growing new near-duplicate
  entry points

## Protocol (per review; all COMPAT-tagged)

- Feature flags in `server_info.features`, each with dated `COMPAT(...)` tags,
  emitted in websocket-server: `checkoutCheckpoints` (Stage B),
  `turnDiffs` (Stage C). The client gates every new enum value / RPC on them.
- Compare schema: extend the mode enum; add optional `agentId`, `turnId`
  fields (plain `.optional()`, no defaults on non-primitives; fields on
  brand-new messages may be required).
- `checkout.checkpoint.create.request/response` — manual baseline capture,
  responds with `{ treeOid, capturedAt }` envelope per rpc-namespacing
  (`payload` wrapper, `requestId`, `error: CheckoutErrorSchema.nullable()`).
  Baseline discovery for reconnecting clients: new OPTIONAL field on
  `checkout_status_response` (`checkpointBaseline?: { treeOid, capturedAt }`)
  — optional field on an existing message is compatible both directions.
  Baseline is checkout-backed (shared by same-cwd workspaces), single slot,
  replace-on-create.
- `agent.turns.list.request/response` — turn records for an agent (Stage C;
  powers Stage D's list). `outcome` and any status field are OPEN `z.string()`
  with client-side normalization — closed enums in daemon→app payloads break
  old apps when extended, and that direction cannot be gated after shipping.
- Reuse `ParsedDiffFileSchema` by import. `CheckoutErrorSchema` is reused in
  checkout-domain responses only — its closed code enum must NOT enter
  agent-domain payloads (`agent.turns.list` uses `error: z.string().nullable()`
  per the existing agent.\* convention). Never copy fields; never include
  `subscriptionId` outside the subscription.
- The subscription payload gains an optional open-string `turnState` field in
  Stage C so clients can tell an active (live) turn diff from a frozen
  completed one; additive-optional, compatible both directions.
- Pure structural zod, discriminated unions, registered in both message
  unions; zod-aot generation must pass.

## Client (per review)

- ONE compare axis. `DiffModeMenu` grows a separated section: Uncommitted,
  Committed, divider, "Since baseline" (Stage B) / "Latest turn" (Stage C).
  No sibling picker (phone toolbar holds two pickers max; two selected values
  for one document is an impossible-state bug).
- Turn/baseline modes get their own mode identity that does NOT participate
  in `diffModeOverrides` dirty-expiry (expiry-on-dirty-flip would snap the
  panel back to Uncommitted the moment the agent writes a file). Discard and
  review drafts stay off these modes.
- "Latest turn" requires an explicit `agentId` from the focused agent
  context; when Changes has no agent, the entry is disabled with copy saying
  so. Never inferred from activity recency. Agent/turn identity joins the
  query key (directory-backed queries collide across same-cwd workspaces
  otherwise).
- Stage B capture action: "Set baseline" in the Changes overflow menu (next
  to Refresh), pending state while capturing, auto-switch to "Since baseline"
  on success, in-panel error + Retry on failure (copy the PR pane's retry,
  not the current text-only diff error). No toolbar button. "Checkpoint" is
  not a product noun; glossary gets "baseline" if the term ships.
- State matrix: gated (flag absent → section hidden, like `commitsList`); no
  agent (disabled entry + copy); no turns yet; active turn with empty delta
  ("no changes yet" — distinct copy); completed turn with empty delta ("this
  turn didn't change files"); `diffTooLarge` (reuse `DiffTooLargeState`);
  RPC failure (in-panel retry).

## Stages (vertical slices, TDD per docs/testing.md)

- **A. Daemon capture core** — `turn-diff/capture.ts` + alternate-index diff
  support in checkout-git + capture-identity cache keys. Pure server, no
  protocol. Unit tests on real temp repos.
- **B. Manual baseline** — `checkoutCheckpoints` flag, `mode: "checkpoint"`,
  create RPC, status field, client menu entry + overflow action. Proves the
  transport end-to-end. (James explicitly OK'd this as a shippable MVP.)
- **C. Automatic turn diffs** — turn-diff-store/service, lifecycle hooks,
  `turnDiffs` flag, `mode: "turn"`, `agent.turns.list`, frozen terminal
  renders, client "Latest turn" entry.
- **D. Previous turns UI** — later; reuses CommitsSection's collapse chrome
  only (its click-opens-tab behavior is not the wanted in-panel history).

## Tests

- Capture unit (real temp git repos, no mocks): dirty index + untracked;
  formerly-untracked file modified after capture shows as MODIFIED not
  deleted (the v1 bug, pinned forever as a regression test); unborn repo;
  ignored files excluded; real index/worktree/HEAD/stash untouched
  (before/after assertion); ref survives `git gc`; timeout fail-open;
  concurrent captures serialize per worktree.
- Store unit: journal recovery for each interrupted phase; abandoned-on-
  restart; retention count/age pruning removes records and refs together.
- Turn integration (agent-manager unit + one daemon e2e file): turn produces
  exactly the in-turn edits; commit mid-turn still shows (tree compare is
  HEAD-independent); cancel → abandoned; second turn's start equals first
  turn's frozen end state when idle between.
- Protocol: parse-compat both directions, zod-aot passes, flag-gating test.
- Client Playwright (targeted spec): menu section gated by flag; set-baseline
  pending/success/auto-switch/failure-retry (per the fallible-action bar);
  latest-turn disabled without agent; empty-state copies.

## Verification discipline (matches repo rules)

Per-file `npx vitest run <changed-file> --bail=1`; `npm run typecheck`,
`npm run lint`, `npm run format`; one targeted Playwright spec locally; full
suites belong to CI. Small single-topic commits, review-ordered; no commit
contains code a later commit rewrites.

## Upstream

No existing turn-diff/checkpoint work upstream (searched 2026-08-23).
CONTRIBUTING.md auto-closes feature issues; if we upstream, open a GitHub
Discussion framed as a workflow. Build here first.

import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, readFile, readdir, realpath, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { resolveGitRevParsePath } from "../../utils/git-rev-parse-path.js";
import { expandTilde } from "../../utils/path.js";
import {
  runGitCommand,
  runWithGitCommandPriority,
  type GitCommandOptions,
  type GitCommandResult,
} from "../../utils/run-git-command.js";
import { writeJsonFileAtomic } from "../atomic-file.js";

export const TURN_DIFF_CAPTURE_TIMEOUT_MS = 5_000;

const CaptureIndexMetadataSchema = z.object({
  ignoreFingerprint: z.string(),
  gitCommonDir: z.string(),
  worktreeRoot: z.string(),
});

type CaptureIndexMetadata = z.infer<typeof CaptureIndexMetadataSchema>;
type CapturePurpose = "start" | "end" | "baseline";
type CaptureLane = "foreground" | "now";

interface CaptureQueueJob {
  run: () => Promise<void>;
  signal: AbortSignal;
  abort: () => void;
}

interface CaptureQueue {
  active: boolean;
  foreground: CaptureQueueJob[];
  now: CaptureQueueJob[];
}

interface CaptureExecutionState {
  phase: "queued" | "running";
}

interface CaptureAttempt {
  abortController: AbortController;
  cancelDeadline: () => void;
  execution: CaptureExecutionState;
  startedAt: number;
  timeoutMs: number;
}

interface CaptureTiming {
  deadline: number;
  timeoutMs: number;
}

interface CaptureGitInput {
  cwd: string;
  args: string[];
  attempt: CaptureAttempt;
  timing: CaptureTiming;
  runtime: CaptureRuntime;
  purpose: CapturePurpose | "now";
  envOverlay?: Record<string, string>;
  acceptExitCodes?: number[];
}

interface CaptureTreeInput {
  identity: WorktreeIdentity;
  paseoHome: string;
  attempt: CaptureAttempt;
  timing: CaptureTiming;
  runtime: CaptureRuntime;
  purpose: CapturePurpose | "now";
}

interface CaptureTreeResult {
  treeOid: string;
  captureCompletedAt: number;
}

interface IgnorePathState {
  gitignorePaths: string[];
  fingerprintPaths: string[];
  coreExcludesFile: string | null;
  fingerprint: string;
}

interface CaptureDeadlineScheduler {
  schedule(callback: () => void, delayMs: number): () => void;
}

export interface CaptureRuntime {
  runGit: (args: string[], options: GitCommandOptions) => Promise<GitCommandResult>;
  now: () => number;
  deadlines: CaptureDeadlineScheduler;
}

const defaultCaptureRuntime: CaptureRuntime = {
  runGit: runGitCommand,
  now: Date.now,
  deadlines: {
    schedule(callback, delayMs) {
      const handle = setTimeout(callback, delayMs);
      return () => clearTimeout(handle);
    },
  },
};

const captureQueues = new Map<string, CaptureQueue>();
const nowCaptures = new Map<string, Promise<EphemeralWorktreeCaptureResult>>();
const worktreeIdentityByCwd = new Map<string, WorktreeIdentity>();
const ignorePathsByWorktree = new Map<string, IgnorePathState>();

interface CapturedTree {
  treeOid: string;
  worktreeRoot: string;
}

export interface WorktreeCapture extends CapturedTree {
  status: "captured";
  refName: string;
  gitCommonDir: string;
  captureStartedAt: number;
  captureCompletedAt: number;
}

export interface EphemeralWorktreeCapture extends CapturedTree {
  status: "captured";
  gitCommonDir: string;
  captureStartedAt: number;
  captureCompletedAt: number;
}

export type CaptureFailureReason = "timeout_queued" | "timeout_running" | "git_error";

export interface FailedWorktreeCapture {
  status: "failed";
  reason: CaptureFailureReason;
  error: string;
  captureStartedAt: number;
  captureCompletedAt: number;
}

export type WorktreeCaptureResult = WorktreeCapture | FailedWorktreeCapture;
export type EphemeralWorktreeCaptureResult = EphemeralWorktreeCapture | FailedWorktreeCapture;

export interface CaptureWorktreeInput {
  cwd: string;
  paseoHome: string;
  serverId: string;
  captureId: string;
  purpose?: CapturePurpose;
  timeoutMs?: number;
  onPhase?: (phase: WorktreeCapturePhase) => Promise<void>;
  runtime?: CaptureRuntime;
}

export interface CaptureNowInput {
  cwd: string;
  paseoHome: string;
  timeoutMs?: number;
  runtime?: CaptureRuntime;
}

export interface WorktreeCapturePhase extends WorktreeIdentity {
  phase: "identity_resolved" | "tree_written";
  refName: string;
  treeOid: string | null;
}

export interface WorktreeIdentity {
  worktreeRoot: string;
  gitCommonDir: string;
}

export interface PaseoCaptureRef {
  gitCommonDir: string;
  refName: string;
}

class CaptureDeadlineError extends Error {
  readonly reason: Exclude<CaptureFailureReason, "git_error">;

  constructor(timeoutMs: number, phase: CaptureExecutionState["phase"]) {
    const reason = phase === "queued" ? "timeout_queued" : "timeout_running";
    super(`Turn diff capture timed out after ${timeoutMs}ms (${reason})`);
    this.name = "CaptureDeadlineError";
    this.reason = reason;
  }
}

function hashPath(path: string): string {
  return createHash("sha256").update(path).digest("hex");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function worktreeIdentityKey(identity: WorktreeIdentity): string {
  return `${identity.gitCommonDir}\0${identity.worktreeRoot}`;
}

function cwdIdentityKey(cwd: string): string {
  return resolve(expandTilde(cwd));
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }
}

function getRemainingTimeout(input: {
  timing: CaptureTiming;
  runtime: CaptureRuntime;
  execution: CaptureExecutionState;
}): number {
  const remainingMs = input.timing.deadline - input.runtime.now();
  if (remainingMs <= 0) {
    throw new CaptureDeadlineError(input.timing.timeoutMs, input.execution.phase);
  }
  return remainingMs;
}

function runCaptureGit(input: CaptureGitInput): Promise<string> {
  const run = () =>
    input.runtime
      .runGit(input.args, {
        cwd: input.cwd,
        signal: input.attempt.abortController.signal,
        timeout: getRemainingTimeout({
          timing: input.timing,
          runtime: input.runtime,
          execution: input.attempt.execution,
        }),
        onStart: () => {
          input.attempt.execution.phase = "running";
        },
        ...(input.envOverlay ? { envOverlay: input.envOverlay } : {}),
        ...(input.acceptExitCodes ? { acceptExitCodes: input.acceptExitCodes } : {}),
      })
      .then((command) => command.stdout.trim());
  return input.purpose === "start" ? runWithGitCommandPriority("high", run) : run();
}

function createCaptureAttempt(input: {
  timeoutMs: number;
  runtime: CaptureRuntime;
}): CaptureAttempt {
  const startedAt = input.runtime.now();
  const execution: CaptureExecutionState = { phase: "queued" };
  const abortController = new AbortController();
  const expire = () => {
    abortController.abort(new CaptureDeadlineError(input.timeoutMs, execution.phase));
  };
  const cancelDeadline =
    input.timeoutMs <= 0
      ? () => undefined
      : input.runtime.deadlines.schedule(expire, input.timeoutMs);
  if (input.timeoutMs <= 0) expire();
  return {
    abortController,
    cancelDeadline,
    execution,
    startedAt,
    timeoutMs: input.timeoutMs,
  };
}

function captureFailure(input: {
  error: unknown;
  attempt: CaptureAttempt;
  runtime: CaptureRuntime;
}): FailedWorktreeCapture {
  const abortReason: unknown = input.attempt.abortController.signal.reason;
  let deadlineError: CaptureDeadlineError | null = null;
  if (input.error instanceof CaptureDeadlineError) {
    deadlineError = input.error;
  } else if (abortReason instanceof CaptureDeadlineError) {
    deadlineError = abortReason;
  }
  return {
    status: "failed",
    reason: deadlineError?.reason ?? "git_error",
    error: deadlineError?.message ?? errorMessage(input.error),
    captureStartedAt: input.attempt.startedAt,
    captureCompletedAt: input.runtime.now(),
  };
}

function queueFor(worktreeRoot: string): CaptureQueue {
  const existing = captureQueues.get(worktreeRoot);
  if (existing) return existing;
  const created: CaptureQueue = { active: false, foreground: [], now: [] };
  captureQueues.set(worktreeRoot, created);
  return created;
}

function removeQueueJob(queue: CaptureQueueJob[], job: CaptureQueueJob): void {
  const index = queue.indexOf(job);
  if (index >= 0) queue.splice(index, 1);
}

function drainCaptureQueue(worktreeRoot: string, queue: CaptureQueue): void {
  if (queue.active) return;
  const job = queue.foreground.shift() ?? queue.now.shift();
  if (!job) {
    captureQueues.delete(worktreeRoot);
    return;
  }
  queue.active = true;
  job.signal.removeEventListener("abort", job.abort);
  void job.run().finally(() => {
    queue.active = false;
    drainCaptureQueue(worktreeRoot, queue);
  });
}

function enqueueCapture<T>(input: {
  worktreeRoot: string;
  lane: CaptureLane;
  signal: AbortSignal;
  operation: () => Promise<T>;
}): Promise<T> {
  return new Promise((resolveJob, rejectJob) => {
    const queue = queueFor(input.worktreeRoot);
    const target = input.lane === "foreground" ? queue.foreground : queue.now;
    const job: CaptureQueueJob = {
      run: async () => {
        try {
          resolveJob(await input.operation());
        } catch (error) {
          rejectJob(error);
        }
      },
      signal: input.signal,
      abort: () => {
        removeQueueJob(target, job);
        const reason: unknown = input.signal.reason;
        rejectJob(reason instanceof Error ? reason : new Error("Turn diff capture canceled"));
      },
    };
    if (input.signal.aborted) {
      job.abort();
      return;
    }
    input.signal.addEventListener("abort", job.abort, { once: true });
    target.push(job);
    drainCaptureQueue(input.worktreeRoot, queue);
  });
}

export function assertValidGitRefComponent(component: string): void {
  const containsForbiddenCharacter = Array.from(component).some((character) => {
    const code = character.charCodeAt(0);
    return (
      code < 0x20 ||
      code === 0x7f ||
      character === " " ||
      character === "~" ||
      character === "^" ||
      character === ":" ||
      character === "?" ||
      character === "*" ||
      character === "[" ||
      character === "\\" ||
      character === "/"
    );
  });
  if (
    component.length === 0 ||
    component === "@" ||
    component.startsWith(".") ||
    component.endsWith(".") ||
    component.endsWith(".lock") ||
    component.includes("..") ||
    component.includes("@{") ||
    containsForbiddenCharacter
  ) {
    throw new Error(`Invalid Git ref component: ${JSON.stringify(component)}`);
  }
}

export function buildPaseoCaptureRefName(serverId: string, captureId: string): string {
  assertValidGitRefComponent(serverId);
  const captureComponents = captureId.split("/");
  for (const component of captureComponents) assertValidGitRefComponent(component);
  return `refs/paseo/${serverId}/${captureComponents.join("/")}`;
}

async function resolveWorktreeIdentityBeforeDeadline(input: {
  cwd: string;
  attempt: CaptureAttempt;
  timing: CaptureTiming;
  runtime: CaptureRuntime;
  purpose: CapturePurpose | "now";
}): Promise<WorktreeIdentity> {
  const cacheKey = cwdIdentityKey(input.cwd);
  const cached = worktreeIdentityByCwd.get(cacheKey);
  if (cached) return cached;
  const gitInput = {
    cwd: input.cwd,
    attempt: input.attempt,
    timing: input.timing,
    runtime: input.runtime,
    purpose: input.purpose,
  };
  const identityOutput = await runCaptureGit({
    ...gitInput,
    args: ["rev-parse", "--show-toplevel", "--git-common-dir"],
  });
  const [worktreeOutput = "", commonDirOutput = ""] = identityOutput.split("\n");
  const commonDir = resolveGitRevParsePath(input.cwd, commonDirOutput);
  if (!worktreeOutput || !commonDir) {
    throw new Error(`Unable to resolve Git worktree identity for ${input.cwd}`);
  }
  const [worktreeRoot, gitCommonDir] = await Promise.all([
    realpath(resolve(worktreeOutput)),
    realpath(commonDir),
  ]);
  const identity = { worktreeRoot, gitCommonDir };
  worktreeIdentityByCwd.set(cacheKey, identity);
  return identity;
}

export async function resolveWorktreeIdentity(cwd: string): Promise<WorktreeIdentity> {
  const cacheKey = cwdIdentityKey(cwd);
  const cached = worktreeIdentityByCwd.get(cacheKey);
  if (cached) return cached;
  const identity = await runGitCommand(["rev-parse", "--show-toplevel", "--git-common-dir"], {
    cwd,
  });
  const [worktreeRootOutput = "", commonDirOutput = ""] = identity.stdout.trim().split("\n");
  const gitCommonDir = resolveGitRevParsePath(cwd, commonDirOutput);
  if (!worktreeRootOutput || !gitCommonDir) {
    throw new Error(`Unable to resolve Git worktree identity for ${cwd}`);
  }
  const [worktreeRoot, canonicalGitCommonDir] = await Promise.all([
    realpath(resolve(worktreeRootOutput)),
    realpath(gitCommonDir),
  ]);
  const resolvedIdentity = { worktreeRoot, gitCommonDir: canonicalGitCommonDir };
  worktreeIdentityByCwd.set(cacheKey, resolvedIdentity);
  return resolvedIdentity;
}

export function getCaptureIndexPath(input: {
  paseoHome: string;
  worktreeRoot: string;
  gitCommonDir: string;
}): string {
  return join(
    input.paseoHome,
    "turn-diffs",
    "indexes",
    hashPath(input.gitCommonDir),
    `${hashPath(input.worktreeRoot)}.index`,
  );
}

export async function listCaptureIndexIdentities(paseoHome: string): Promise<WorktreeIdentity[]> {
  const indexesRoot = join(paseoHome, "turn-diffs", "indexes");
  let gitDirectories: string[];
  try {
    gitDirectories = await readdir(indexesRoot);
  } catch (error) {
    if (isMissingFile(error)) return [];
    throw error;
  }

  const identities = new Map<string, WorktreeIdentity>();
  for (const gitDirectory of gitDirectories) {
    const directory = join(indexesRoot, gitDirectory);
    let entries: string[];
    try {
      entries = await readdir(directory);
    } catch (error) {
      if (isMissingFile(error)) continue;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.endsWith(".index.metadata.json")) continue;
      const indexPath = join(directory, entry.slice(0, -".metadata.json".length));
      const metadata = await readCaptureIndexMetadata(indexPath);
      if (!metadata) continue;
      identities.set(`${metadata.gitCommonDir}\0${metadata.worktreeRoot}`, {
        gitCommonDir: metadata.gitCommonDir,
        worktreeRoot: metadata.worktreeRoot,
      });
    }
  }
  return Array.from(identities.values());
}

export async function pruneOrphanedPaseoCaptureRefs(input: {
  paseoHome: string;
  serverId: string;
  referencedRefs: PaseoCaptureRef[];
}): Promise<void> {
  assertValidGitRefComponent(input.serverId);
  const expectedRefsByGitCommonDir = new Map<string, Set<string>>();
  const gitCommonDirs = new Set<string>();
  for (const captureRef of input.referencedRefs) {
    gitCommonDirs.add(captureRef.gitCommonDir);
    const expectedRefs = expectedRefsByGitCommonDir.get(captureRef.gitCommonDir) ?? new Set();
    expectedRefs.add(captureRef.refName);
    expectedRefsByGitCommonDir.set(captureRef.gitCommonDir, expectedRefs);
  }
  for (const identity of await listCaptureIndexIdentities(input.paseoHome)) {
    gitCommonDirs.add(identity.gitCommonDir);
  }

  const namespace = `refs/paseo/${input.serverId}/`;
  for (const gitCommonDir of gitCommonDirs) {
    if (!(await pathExists(gitCommonDir))) continue;
    const expectedRefs = expectedRefsByGitCommonDir.get(gitCommonDir) ?? new Set<string>();
    const listed = await runGitCommand(
      ["--git-dir", gitCommonDir, "for-each-ref", "--format=%(refname)", namespace],
      { cwd: gitCommonDir },
    );
    for (const refName of listed.stdout.split("\n").filter(Boolean)) {
      if (expectedRefs.has(refName)) continue;
      await runGitCommand(["--git-dir", gitCommonDir, "update-ref", "-d", refName], {
        cwd: gitCommonDir,
      });
    }
  }
}

function captureIndexMetadataPath(indexPath: string): string {
  return `${indexPath}.metadata.json`;
}

async function readCaptureIndexMetadata(indexPath: string): Promise<CaptureIndexMetadata | null> {
  try {
    const parsed = CaptureIndexMetadataSchema.safeParse(
      JSON.parse(await readFile(captureIndexMetadataPath(indexPath), "utf8")),
    );
    return parsed.success ? parsed.data : null;
  } catch (error) {
    if (isMissingFile(error)) return null;
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

async function statIgnorePaths(
  paths: string[],
  coreExcludesFile: string | null,
): Promise<{
  fingerprint: string;
  missingPaths: Set<string>;
}> {
  const hash = createHash("sha256");
  const missingPaths = new Set<string>();
  hash.update("core.excludesFile\0");
  hash.update(coreExcludesFile ?? "<unset>");
  hash.update("\0");
  for (const path of paths) {
    hash.update(path);
    hash.update("\0");
    try {
      const file = await stat(path);
      hash.update(`${file.mtimeMs}\0${file.size}`);
    } catch (error) {
      if (!isMissingFile(error)) throw error;
      missingPaths.add(path);
      hash.update("<missing>");
    }
    hash.update("\0");
  }
  return { fingerprint: hash.digest("hex"), missingPaths };
}

async function readCoreExcludesFile(input: CaptureTreeInput): Promise<string | null> {
  const output = await runCaptureGit({
    cwd: input.identity.worktreeRoot,
    args: ["config", "--path", "--get", "core.excludesFile"],
    attempt: input.attempt,
    timing: input.timing,
    runtime: input.runtime,
    purpose: input.purpose,
    acceptExitCodes: [0, 1],
  });
  return output || null;
}

async function discoverIgnorePaths(
  input: CaptureTreeInput,
  coreExcludesFile: string | null,
): Promise<IgnorePathState> {
  const gitInput = {
    cwd: input.identity.worktreeRoot,
    attempt: input.attempt,
    timing: input.timing,
    runtime: input.runtime,
    purpose: input.purpose,
  };
  const gitignoreOutput = await runCaptureGit({
    ...gitInput,
    args: [
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
      "--",
      ".gitignore",
      ":(glob)**/.gitignore",
    ],
  });
  const gitignorePaths = Array.from(
    new Set(gitignoreOutput.split("\0").filter((path) => path.length > 0)),
  ).sort();
  let excludesPath: string | null = null;
  if (coreExcludesFile) {
    const expandedPath = expandTilde(coreExcludesFile);
    excludesPath = isAbsolute(expandedPath)
      ? expandedPath
      : resolve(input.identity.worktreeRoot, expandedPath);
  }
  const paths = [
    ...gitignorePaths.map((path) => resolve(input.identity.worktreeRoot, path)),
    join(input.identity.gitCommonDir, "info", "exclude"),
    ...(excludesPath ? [excludesPath] : []),
  ];
  const { fingerprint } = await statIgnorePaths(paths, coreExcludesFile);
  return { gitignorePaths, fingerprintPaths: paths, coreExcludesFile, fingerprint };
}

async function computeIgnoreFingerprint(input: CaptureTreeInput): Promise<IgnorePathState> {
  const cacheKey = worktreeIdentityKey(input.identity);
  const coreExcludesFile = await readCoreExcludesFile(input);
  let state = ignorePathsByWorktree.get(cacheKey);
  if (!state || state.coreExcludesFile !== coreExcludesFile) {
    state = await discoverIgnorePaths(input, coreExcludesFile);
    ignorePathsByWorktree.set(cacheKey, state);
    return state;
  }

  const checked = await statIgnorePaths(state.fingerprintPaths, coreExcludesFile);
  const missingGitignore = state.gitignorePaths.some((path) =>
    checked.missingPaths.has(resolve(input.identity.worktreeRoot, path)),
  );
  if (missingGitignore) {
    state = await discoverIgnorePaths(input, coreExcludesFile);
  } else {
    state = { ...state, fingerprint: checked.fingerprint };
  }
  ignorePathsByWorktree.set(cacheKey, state);
  return state;
}

function gitignorePathsFromAddOutput(output: string): string[] {
  const paths: string[] = [];
  for (const line of output.split("\n")) {
    const firstQuote = line.indexOf("'");
    const lastQuote = line.lastIndexOf("'");
    if (firstQuote < 0 || lastQuote <= firstQuote) continue;
    const path = line.slice(firstQuote + 1, lastQuote);
    if (basename(path) === ".gitignore") paths.push(path);
  }
  return paths;
}

async function addOutputChangesGitignorePaths(input: {
  output: string;
  identity: WorktreeIdentity;
  knownPaths: string[];
}): Promise<boolean> {
  const knownPaths = new Set(input.knownPaths);
  for (const path of gitignorePathsFromAddOutput(input.output)) {
    const exists = await pathExists(resolve(input.identity.worktreeRoot, path));
    if (knownPaths.has(path) !== exists) return true;
  }
  return false;
}

async function resolveRealIndexPath(input: CaptureTreeInput): Promise<string | null> {
  const output = await runCaptureGit({
    cwd: input.identity.worktreeRoot,
    args: ["rev-parse", "--git-path", "index"],
    attempt: input.attempt,
    timing: input.timing,
    runtime: input.runtime,
    purpose: input.purpose,
  });
  return resolveGitRevParsePath(input.identity.worktreeRoot, output);
}

async function mustFlattenRealIndex(
  input: CaptureTreeInput,
  realIndexPath: string,
): Promise<boolean> {
  const splitIndex = await runCaptureGit({
    cwd: input.identity.worktreeRoot,
    args: ["config", "--bool", "--get", "core.splitIndex"],
    attempt: input.attempt,
    timing: input.timing,
    runtime: input.runtime,
    purpose: input.purpose,
    acceptExitCodes: [0, 1],
  });
  const entries = await readdir(dirname(realIndexPath));
  return splitIndex === "true" || entries.some((entry) => entry.startsWith("sharedindex."));
}

async function seedCaptureIndex(input: CaptureTreeInput, indexPath: string): Promise<void> {
  const envOverlay = { GIT_INDEX_FILE: indexPath, LC_ALL: "C" };
  const realIndexPath = await resolveRealIndexPath(input);
  const copyRealIndex =
    realIndexPath !== null &&
    (await pathExists(realIndexPath)) &&
    !(await mustFlattenRealIndex(input, realIndexPath));
  if (copyRealIndex && realIndexPath) {
    await copyFile(realIndexPath, indexPath);
    return;
  }
  const gitInput = {
    cwd: input.identity.worktreeRoot,
    attempt: input.attempt,
    timing: input.timing,
    runtime: input.runtime,
    purpose: input.purpose,
    envOverlay,
  };
  await runCaptureGit({ ...gitInput, args: ["read-tree", "--empty"] });
  const head = await runCaptureGit({
    ...gitInput,
    args: ["rev-parse", "--verify", "--quiet", "HEAD"],
    acceptExitCodes: [0, 1],
  });
  if (head) await runCaptureGit({ ...gitInput, args: ["read-tree", "HEAD"] });
}

async function invalidateCaptureIndex(indexPath: string): Promise<void> {
  await Promise.all([
    rm(indexPath, { force: true }),
    rm(`${indexPath}.lock`, { force: true }),
    rm(captureIndexMetadataPath(indexPath), { force: true }),
  ]);
}

async function captureTree(input: CaptureTreeInput): Promise<CaptureTreeResult> {
  const indexPath = getCaptureIndexPath({ paseoHome: input.paseoHome, ...input.identity });
  const envOverlay = { GIT_INDEX_FILE: indexPath, LC_ALL: "C" };
  try {
    getRemainingTimeout({
      timing: input.timing,
      runtime: input.runtime,
      execution: input.attempt.execution,
    });
    await mkdir(dirname(indexPath), { recursive: true, mode: 0o700 });
    await rm(`${indexPath}.lock`, { force: true });
    let ignoreState = await computeIgnoreFingerprint(input);
    const metadata = await readCaptureIndexMetadata(indexPath);
    const shouldSeed =
      !(await pathExists(indexPath)) ||
      metadata?.ignoreFingerprint !== ignoreState.fingerprint ||
      metadata.gitCommonDir !== input.identity.gitCommonDir ||
      metadata.worktreeRoot !== input.identity.worktreeRoot;
    if (shouldSeed) await seedCaptureIndex(input, indexPath);
    const addOutput = await runCaptureGit({
      cwd: input.identity.worktreeRoot,
      args: ["add", "-A", "--verbose"],
      attempt: input.attempt,
      timing: input.timing,
      runtime: input.runtime,
      purpose: input.purpose,
      envOverlay,
    });
    if (
      await addOutputChangesGitignorePaths({
        output: addOutput,
        identity: input.identity,
        knownPaths: ignoreState.gitignorePaths,
      })
    ) {
      ignorePathsByWorktree.delete(worktreeIdentityKey(input.identity));
      ignoreState = await computeIgnoreFingerprint(input);
      await seedCaptureIndex(input, indexPath);
      await runCaptureGit({
        cwd: input.identity.worktreeRoot,
        args: ["add", "-A"],
        attempt: input.attempt,
        timing: input.timing,
        runtime: input.runtime,
        purpose: input.purpose,
        envOverlay,
      });
    }
    const treeOid = await runCaptureGit({
      cwd: input.identity.worktreeRoot,
      args: ["write-tree"],
      attempt: input.attempt,
      timing: input.timing,
      runtime: input.runtime,
      purpose: input.purpose,
      envOverlay,
    });
    await chmod(indexPath, 0o600);
    await writeJsonFileAtomic(captureIndexMetadataPath(indexPath), {
      ignoreFingerprint: ignoreState.fingerprint,
      gitCommonDir: input.identity.gitCommonDir,
      worktreeRoot: input.identity.worktreeRoot,
    });
    return { treeOid, captureCompletedAt: input.runtime.now() };
  } catch (error) {
    ignorePathsByWorktree.delete(worktreeIdentityKey(input.identity));
    await invalidateCaptureIndex(indexPath);
    throw error;
  }
}

async function waitForSharedNowCapture(
  capture: Promise<EphemeralWorktreeCaptureResult>,
  signal: AbortSignal,
): Promise<EphemeralWorktreeCaptureResult> {
  if (signal.aborted) throw signal.reason;
  return new Promise((resolveCapture, rejectCapture) => {
    const abort = () => rejectCapture(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void capture.then(
      (result) => {
        signal.removeEventListener("abort", abort);
        resolveCapture(result);
        return undefined;
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        rejectCapture(error);
        return undefined;
      },
    );
  });
}

export async function releaseWorktreeCapture(
  capture: Pick<WorktreeCapture, "refName" | "worktreeRoot"> & { gitCommonDir?: string },
): Promise<void> {
  if (!capture.refName.startsWith("refs/paseo/")) {
    throw new Error(`Refusing to release non-Paseo ref ${capture.refName}`);
  }
  const args = capture.gitCommonDir
    ? ["--git-dir", capture.gitCommonDir, "update-ref", "-d", capture.refName]
    : ["update-ref", "-d", capture.refName];
  await runGitCommand(args, { cwd: capture.gitCommonDir ?? capture.worktreeRoot });
}

export async function captureWorktree(input: CaptureWorktreeInput): Promise<WorktreeCaptureResult> {
  const runtime = input.runtime ?? defaultCaptureRuntime;
  const timeoutMs = input.timeoutMs ?? TURN_DIFF_CAPTURE_TIMEOUT_MS;
  const attempt = createCaptureAttempt({ timeoutMs, runtime });
  const timing = { deadline: attempt.startedAt + timeoutMs, timeoutMs };
  const purpose = input.purpose ?? "start";
  try {
    if (attempt.abortController.signal.aborted) throw attempt.abortController.signal.reason;
    const refName = buildPaseoCaptureRefName(input.serverId, input.captureId);
    const identity = await resolveWorktreeIdentityBeforeDeadline({
      cwd: input.cwd,
      attempt,
      timing,
      runtime,
      purpose,
    });
    await input.onPhase?.({
      phase: "identity_resolved",
      refName,
      treeOid: null,
      ...identity,
    });
    const tree = await enqueueCapture({
      worktreeRoot: identity.worktreeRoot,
      lane: "foreground",
      signal: attempt.abortController.signal,
      operation: async () => {
        const capturedTree = await captureTree({
          identity,
          paseoHome: input.paseoHome,
          attempt,
          timing,
          runtime,
          purpose,
        });
        await input.onPhase?.({
          phase: "tree_written",
          refName,
          treeOid: capturedTree.treeOid,
          ...identity,
        });
        await runCaptureGit({
          cwd: identity.worktreeRoot,
          args: ["update-ref", refName, capturedTree.treeOid],
          attempt,
          timing,
          runtime,
          purpose,
        });
        return capturedTree;
      },
    });
    return {
      status: "captured",
      treeOid: tree.treeOid,
      refName,
      worktreeRoot: identity.worktreeRoot,
      gitCommonDir: identity.gitCommonDir,
      captureStartedAt: attempt.startedAt,
      captureCompletedAt: tree.captureCompletedAt,
    };
  } catch (error) {
    worktreeIdentityByCwd.delete(cwdIdentityKey(input.cwd));
    return captureFailure({ error, attempt, runtime });
  } finally {
    attempt.cancelDeadline();
  }
}

export async function captureWorktreeNow(
  input: CaptureNowInput,
): Promise<EphemeralWorktreeCaptureResult> {
  const runtime = input.runtime ?? defaultCaptureRuntime;
  const timeoutMs = input.timeoutMs ?? TURN_DIFF_CAPTURE_TIMEOUT_MS;
  const attempt = createCaptureAttempt({ timeoutMs, runtime });
  const timing = { deadline: attempt.startedAt + timeoutMs, timeoutMs };
  try {
    if (attempt.abortController.signal.aborted) throw attempt.abortController.signal.reason;
    const identity = await resolveWorktreeIdentityBeforeDeadline({
      cwd: input.cwd,
      attempt,
      timing,
      runtime,
      purpose: "now",
    });
    const existing = nowCaptures.get(identity.worktreeRoot);
    if (existing) {
      return await waitForSharedNowCapture(existing, attempt.abortController.signal);
    }
    const capture = (async (): Promise<EphemeralWorktreeCaptureResult> => {
      try {
        const tree = await enqueueCapture({
          worktreeRoot: identity.worktreeRoot,
          lane: "now",
          signal: attempt.abortController.signal,
          operation: () =>
            captureTree({
              identity,
              paseoHome: input.paseoHome,
              attempt,
              timing,
              runtime,
              purpose: "now",
            }),
        });
        return {
          status: "captured",
          treeOid: tree.treeOid,
          worktreeRoot: identity.worktreeRoot,
          gitCommonDir: identity.gitCommonDir,
          captureStartedAt: attempt.startedAt,
          captureCompletedAt: tree.captureCompletedAt,
        };
      } catch (error) {
        return captureFailure({ error, attempt, runtime });
      }
    })();
    nowCaptures.set(identity.worktreeRoot, capture);
    try {
      return await capture;
    } finally {
      if (nowCaptures.get(identity.worktreeRoot) === capture) {
        nowCaptures.delete(identity.worktreeRoot);
      }
    }
  } catch (error) {
    worktreeIdentityByCwd.delete(cwdIdentityKey(input.cwd));
    return captureFailure({ error, attempt, runtime });
  } finally {
    attempt.cancelDeadline();
  }
}

import { createHash } from "node:crypto";
import { chmod, mkdir, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { resolveGitRevParsePath } from "../../utils/git-rev-parse-path.js";
import { runGitCommand } from "../../utils/run-git-command.js";

export const TURN_DIFF_CAPTURE_TIMEOUT_MS = 5_000;

const captureTails = new Map<string, Promise<void>>();

export interface CaptureContext {
  treeOid: string;
  indexPath: string;
  worktreeRoot: string;
}

export interface WorktreeCapture extends CaptureContext {
  status: "captured";
  refName: string;
  gitCommonDir: string;
  captureStartedAt: number;
  captureCompletedAt: number;
}

export interface FailedWorktreeCapture {
  status: "failed";
  error: string;
  captureStartedAt: number;
  captureCompletedAt: number;
}

export type WorktreeCaptureResult = WorktreeCapture | FailedWorktreeCapture;

export interface CaptureWorktreeInput {
  cwd: string;
  paseoHome: string;
  serverId: string;
  captureId: string;
  timeoutMs?: number;
  onPhase?: (phase: WorktreeCapturePhase) => Promise<void>;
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

interface CaptureTiming {
  startedAt: number;
  deadline: number;
  timeoutMs: number;
}

interface CaptureGitInput {
  cwd: string;
  args: string[];
  timing: CaptureTiming;
  signal: AbortSignal;
  envOverlay?: Record<string, string>;
}

interface CaptureBeforeDeadlineInput {
  capture: CaptureWorktreeInput;
  timing: CaptureTiming;
  signal: AbortSignal;
}

class CaptureTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Turn diff capture timed out after ${timeoutMs}ms`);
    this.name = "CaptureTimeoutError";
  }
}

function hashPath(path: string): string {
  return createHash("sha256").update(path).digest("hex");
}

function getRemainingTimeout(deadlineMs: number, timeoutMs: number): number {
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) {
    throw new CaptureTimeoutError(timeoutMs);
  }
  return remainingMs;
}

async function runCaptureGit(input: CaptureGitInput): Promise<string> {
  const command = await runGitCommand(input.args, {
    cwd: input.cwd,
    signal: input.signal,
    timeout: getRemainingTimeout(input.timing.deadline, input.timing.timeoutMs),
    ...(input.envOverlay ? { envOverlay: input.envOverlay } : {}),
  });
  return command.stdout.trim();
}

async function resolveWorktreeIdentityBeforeDeadline(
  input: Pick<CaptureGitInput, "cwd" | "timing" | "signal">,
): Promise<WorktreeIdentity> {
  const worktreeOutput = await runCaptureGit({
    ...input,
    args: ["rev-parse", "--show-toplevel"],
  });
  const commonDirOutput = await runCaptureGit({
    ...input,
    args: ["rev-parse", "--git-common-dir"],
  });
  const commonDir = resolveGitRevParsePath(input.cwd, commonDirOutput);
  if (!worktreeOutput || !commonDir) {
    throw new Error(`Unable to resolve Git worktree identity for ${input.cwd}`);
  }
  const [worktreeRoot, gitCommonDir] = await Promise.all([
    realpath(resolve(worktreeOutput)),
    realpath(commonDir),
  ]);
  return { worktreeRoot, gitCommonDir };
}

export async function resolveWorktreeIdentity(cwd: string): Promise<WorktreeIdentity> {
  const [worktree, commonDir] = await Promise.all([
    runGitCommand(["rev-parse", "--show-toplevel"], { cwd }),
    runGitCommand(["rev-parse", "--git-common-dir"], { cwd }),
  ]);
  const gitCommonDir = resolveGitRevParsePath(cwd, commonDir.stdout.trim());
  if (!worktree.stdout.trim() || !gitCommonDir) {
    throw new Error(`Unable to resolve Git worktree identity for ${cwd}`);
  }
  const [worktreeRoot, canonicalGitCommonDir] = await Promise.all([
    realpath(resolve(worktree.stdout.trim())),
    realpath(gitCommonDir),
  ]);
  return { worktreeRoot, gitCommonDir: canonicalGitCommonDir };
}

async function serializeCapture<T>(worktreeRoot: string, operation: () => Promise<T>): Promise<T> {
  const previous = captureTails.get(worktreeRoot) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolveCurrent) => {
    release = resolveCurrent;
  });
  const tail = previous.then(() => current);
  captureTails.set(worktreeRoot, tail);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (captureTails.get(worktreeRoot) === tail) {
      captureTails.delete(worktreeRoot);
    }
  }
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function withCaptureIndex<T>(
  capture: CaptureContext,
  operation: () => Promise<T>,
): Promise<T> {
  return serializeCapture(capture.worktreeRoot, async () => {
    await runGitCommand(["read-tree", capture.treeOid], {
      cwd: capture.worktreeRoot,
      envOverlay: { GIT_INDEX_FILE: capture.indexPath, LC_ALL: "C" },
    });
    return operation();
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

async function captureBeforeDeadline(input: CaptureBeforeDeadlineInput): Promise<WorktreeCapture> {
  const { capture, timing, signal } = input;
  getRemainingTimeout(timing.deadline, timing.timeoutMs);
  const identity = await resolveWorktreeIdentityBeforeDeadline({
    cwd: capture.cwd,
    timing,
    signal,
  });
  const refName = `refs/paseo/${capture.serverId}/captures/${capture.captureId}`;
  await capture.onPhase?.({
    phase: "identity_resolved",
    refName,
    treeOid: null,
    ...identity,
  });
  getRemainingTimeout(timing.deadline, timing.timeoutMs);
  return serializeCapture(identity.worktreeRoot, async () => {
    const indexPath = getCaptureIndexPath({ paseoHome: capture.paseoHome, ...identity });
    const envOverlay = { GIT_INDEX_FILE: indexPath, LC_ALL: "C" };

    getRemainingTimeout(timing.deadline, timing.timeoutMs);
    await mkdir(dirname(indexPath), { recursive: true, mode: 0o700 });
    await runCaptureGit({
      cwd: identity.worktreeRoot,
      args: ["read-tree", "--empty"],
      timing,
      signal,
      envOverlay,
    });
    const head = await runGitCommand(["rev-parse", "--verify", "--quiet", "HEAD"], {
      cwd: identity.worktreeRoot,
      signal,
      timeout: getRemainingTimeout(timing.deadline, timing.timeoutMs),
      acceptExitCodes: [0, 1],
    });
    if (head.exitCode === 0) {
      await runCaptureGit({
        cwd: identity.worktreeRoot,
        args: ["read-tree", "HEAD"],
        timing,
        signal,
        envOverlay,
      });
    }
    await runCaptureGit({
      cwd: identity.worktreeRoot,
      args: ["add", "-A"],
      timing,
      signal,
      envOverlay,
    });
    const treeOid = await runCaptureGit({
      cwd: identity.worktreeRoot,
      args: ["write-tree"],
      timing,
      signal,
      envOverlay,
    });
    await capture.onPhase?.({
      phase: "tree_written",
      refName,
      treeOid,
      ...identity,
    });
    getRemainingTimeout(timing.deadline, timing.timeoutMs);
    await runCaptureGit({
      cwd: identity.worktreeRoot,
      args: ["update-ref", refName, treeOid],
      timing,
      signal,
    });
    await chmod(indexPath, 0o600);

    return {
      status: "captured",
      treeOid,
      indexPath,
      refName,
      worktreeRoot: identity.worktreeRoot,
      gitCommonDir: identity.gitCommonDir,
      captureStartedAt: timing.startedAt,
      captureCompletedAt: Date.now(),
    };
  });
}

export async function captureWorktree(input: CaptureWorktreeInput): Promise<WorktreeCaptureResult> {
  const startedAt = Date.now();
  const timeoutMs = input.timeoutMs ?? TURN_DIFF_CAPTURE_TIMEOUT_MS;
  const timing = { startedAt, deadline: startedAt + timeoutMs, timeoutMs };
  const abortController = new AbortController();
  const timeoutError = new CaptureTimeoutError(timeoutMs);
  let timeoutHandle: NodeJS.Timeout | null = null;
  const timeout = new Promise<never>((_resolve, reject) => {
    timeoutHandle = setTimeout(() => {
      reject(timeoutError);
      abortController.abort(timeoutError);
    }, timeoutMs);
  });

  const capture = captureBeforeDeadline({ capture: input, timing, signal: abortController.signal });
  // When the timeout wins the race, the aborted capture still rejects later;
  // that late rejection must not surface as an unhandled rejection.
  capture.catch(() => {});

  try {
    return await Promise.race([capture, timeout]);
  } catch (error) {
    return {
      status: "failed",
      error: errorMessage(error),
      captureStartedAt: startedAt,
      captureCompletedAt: Date.now(),
    };
  } finally {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
    }
  }
}

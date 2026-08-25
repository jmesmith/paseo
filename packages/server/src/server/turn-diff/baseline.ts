import { createHash } from "node:crypto";
import { readFile, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { runGitCommand } from "../../utils/run-git-command.js";
import { writeJsonFileAtomic } from "../atomic-file.js";
import { buildPaseoCaptureRefName, listCaptureIndexIdentities } from "./capture.js";

const ManualBaselineSchema = z.object({
  gitCommonDir: z.string(),
  worktreeRoot: z.string(),
  treeOid: z.string(),
  refName: z.string(),
  capturedAt: z.string(),
});

export type ManualBaseline = z.infer<typeof ManualBaselineSchema>;

export interface ManualBaselineIdentity {
  gitCommonDir: string;
  worktreeRoot: string;
}

function hashPath(path: string): string {
  return createHash("sha256").update(path).digest("hex");
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export function baselineCaptureId(id: string): string {
  return `baselines/${id}`;
}

export class ManualBaselineStore {
  private readonly mutations = new Map<string, Promise<unknown>>();

  constructor(
    private readonly paseoHome: string,
    private readonly serverId?: string,
  ) {}

  async initialize(): Promise<void> {
    if (!this.serverId) return;
    const records = new Map<string, { baseline: ManualBaseline; filePath: string }>();
    const gitCommonDirs = new Set<string>();
    for (const filePath of await this.listJsonFiles()) {
      const baseline = ManualBaselineSchema.parse(JSON.parse(await readFile(filePath, "utf8")));
      gitCommonDirs.add(baseline.gitCommonDir);
      const validRef =
        baseline.refName.startsWith(this.refNamespace()) &&
        (await this.refMatches(baseline.gitCommonDir, baseline.refName, baseline.treeOid));
      if (!validRef) {
        await rm(filePath, { force: true });
        continue;
      }
      records.set(`${baseline.gitCommonDir}\0${baseline.refName}`, { baseline, filePath });
    }
    for (const identity of await listCaptureIndexIdentities(this.paseoHome)) {
      gitCommonDirs.add(identity.gitCommonDir);
    }

    for (const gitCommonDir of gitCommonDirs) {
      if (!(await this.pathExists(gitCommonDir))) continue;
      const listed = await runGitCommand(
        ["--git-dir", gitCommonDir, "for-each-ref", "--format=%(refname)", this.refNamespace()],
        { cwd: gitCommonDir },
      );
      for (const refName of listed.stdout.split("\n").filter(Boolean)) {
        if (records.has(`${gitCommonDir}\0${refName}`)) continue;
        await runGitCommand(["--git-dir", gitCommonDir, "update-ref", "-d", refName], {
          cwd: gitCommonDir,
        });
      }
    }
  }

  async get(identity: ManualBaselineIdentity): Promise<ManualBaseline | null> {
    try {
      const content = await readFile(this.filePath(identity), "utf8");
      return ManualBaselineSchema.parse(JSON.parse(content));
    } catch (error) {
      if (isMissingFile(error)) return null;
      throw error;
    }
  }

  async replace(baseline: ManualBaseline): Promise<ManualBaseline | null> {
    const parsed = ManualBaselineSchema.parse(baseline);
    const filePath = this.filePath(parsed);
    return this.serializeMutation(filePath, async () => {
      const previous = await this.get(parsed);
      await writeJsonFileAtomic(filePath, parsed);
      return previous;
    });
  }

  private refNamespace(): string {
    return `refs/paseo/${this.serverId}/baselines/`;
  }

  private async refMatches(
    gitCommonDir: string,
    refName: string,
    expectedOid: string,
  ): Promise<boolean> {
    if (!(await this.pathExists(gitCommonDir))) return false;
    const result = await runGitCommand(
      ["--git-dir", gitCommonDir, "show-ref", "--verify", "--hash", refName],
      { cwd: gitCommonDir, acceptExitCodes: [0, 1, 128] },
    );
    return result.exitCode === 0 && result.stdout.trim() === expectedOid;
  }

  private filePath(identity: ManualBaselineIdentity): string {
    return join(
      this.paseoHome,
      "turn-diffs",
      "baselines",
      hashPath(identity.gitCommonDir),
      `${hashPath(identity.worktreeRoot)}.json`,
    );
  }

  private async listJsonFiles(): Promise<string[]> {
    const root = join(this.paseoHome, "turn-diffs", "baselines");
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true, recursive: true });
    } catch (error) {
      if (isMissingFile(error)) return [];
      throw error;
    }
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => join(entry.parentPath, entry.name))
      .sort();
  }

  private async pathExists(path: string): Promise<boolean> {
    try {
      await stat(path);
      return true;
    } catch (error) {
      if (isMissingFile(error)) return false;
      throw error;
    }
  }

  private async serializeMutation<T>(key: string, mutation: () => Promise<T>): Promise<T> {
    const previous = this.mutations.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(mutation);
    this.mutations.set(key, next);
    try {
      return await next;
    } finally {
      if (this.mutations.get(key) === next) this.mutations.delete(key);
    }
  }
}

export function buildBaselineRefName(serverId: string, id: string): string {
  return buildPaseoCaptureRefName(serverId, baselineCaptureId(id));
}

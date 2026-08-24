import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { writeJsonFileAtomic } from "../atomic-file.js";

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

export class ManualBaselineStore {
  private readonly mutations = new Map<string, Promise<unknown>>();

  constructor(private readonly paseoHome: string) {}

  async get(identity: ManualBaselineIdentity): Promise<ManualBaseline | null> {
    try {
      const content = await readFile(this.filePath(identity), "utf8");
      return ManualBaselineSchema.parse(JSON.parse(content));
    } catch (error) {
      if (isMissingFile(error)) {
        return null;
      }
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

  private filePath(identity: ManualBaselineIdentity): string {
    return join(
      this.paseoHome,
      "turn-diffs",
      "baselines",
      hashPath(identity.gitCommonDir),
      `${hashPath(identity.worktreeRoot)}.json`,
    );
  }

  private async serializeMutation<T>(key: string, mutation: () => Promise<T>): Promise<T> {
    const previous = this.mutations.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(mutation);
    this.mutations.set(key, next);
    try {
      return await next;
    } finally {
      if (this.mutations.get(key) === next) {
        this.mutations.delete(key);
      }
    }
  }
}

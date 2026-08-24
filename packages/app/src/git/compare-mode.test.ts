import { describe, expect, it } from "vitest";
import { isGitCompareMode, resolveChangesCompareMode } from "@/git/compare-mode";

describe("isGitCompareMode", () => {
  it("treats uncommitted and base as git compare modes", () => {
    expect(isGitCompareMode("uncommitted")).toBe(true);
    expect(isGitCompareMode("base")).toBe(true);
  });

  it("treats capture modes as not git compare modes", () => {
    expect(isGitCompareMode("checkpoint")).toBe(false);
    expect(isGitCompareMode("turn")).toBe(false);
  });
});

describe("resolveChangesCompareMode", () => {
  it("uses a checkpoint capture when the host advertises checkpoints", () => {
    expect(resolveChangesCompareMode(true, { kind: "checkpoint" }, "uncommitted")).toBe(
      "checkpoint",
    );
  });

  it("keeps the git compare mode when checkpoints are off or unset", () => {
    expect(resolveChangesCompareMode(false, { kind: "checkpoint" }, "base")).toBe("base");
    expect(resolveChangesCompareMode(true, null, "uncommitted")).toBe("uncommitted");
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { queryClient as appQueryClient } from "@/data/query-client";
import { useSessionStore } from "@/stores/session-store";
import {
  __resetCheckoutGitActionsStoreForTests,
  useCheckoutGitActionsStore,
} from "@/git/actions-store";

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn(async () => null),
    setItem: vi.fn(async () => undefined),
    removeItem: vi.fn(async () => undefined),
  },
}));

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("checkout-git-actions-store", () => {
  const serverId = "server-1";
  const cwd = "/tmp/repo/worktrees/feature";
  type CheckoutActionPayload = Awaited<ReturnType<DaemonClient["checkoutCommit"]>>;

  function installClient(): DaemonClient {
    const client = new DaemonClient({
      url: "ws://127.0.0.1:1",
      clientId: "checkout-git-actions-store-test",
      clientType: "browser",
    });
    useSessionStore.getState().initializeSession(serverId, client);
    return client;
  }

  function checkoutActionPayload(errorMessage?: string): CheckoutActionPayload {
    return {
      cwd,
      success: errorMessage === undefined,
      error: errorMessage ? { code: "UNKNOWN", message: errorMessage } : null,
      requestId: "request-1",
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    __resetCheckoutGitActionsStoreForTests();
    appQueryClient.clear();
    useSessionStore.setState((state) => ({ ...state, sessions: {} }));
  });

  afterEach(() => {
    vi.useRealTimers();
    __resetCheckoutGitActionsStoreForTests();
    appQueryClient.clear();
    useSessionStore.setState((state) => ({ ...state, sessions: {} }));
  });

  it("shares pending state per checkout and de-dupes in-flight calls", async () => {
    const deferred = createDeferred<CheckoutActionPayload>();
    const client = installClient();
    vi.spyOn(client, "checkoutCommit").mockImplementation(() => deferred.promise);

    const store = useCheckoutGitActionsStore.getState();

    const first = store.commit({ serverId, cwd });
    const second = store.commit({ serverId, cwd });

    expect(store.getStatus({ serverId, cwd, actionId: "commit" })).toBe("pending");

    deferred.resolve(checkoutActionPayload());
    await Promise.all([first, second]);

    expect(store.getStatus({ serverId, cwd, actionId: "commit" })).toBe("success");

    vi.advanceTimersByTime(1000);
    expect(store.getStatus({ serverId, cwd, actionId: "commit" })).toBe("idle");
  });

  it("runs pull then push sequentially for pull-and-push", async () => {
    const order: string[] = [];
    const client = installClient();
    vi.spyOn(client, "checkoutPull").mockImplementation(async () => {
      order.push("pull");
      return checkoutActionPayload();
    });
    vi.spyOn(client, "checkoutPush").mockImplementation(async () => {
      order.push("push");
      return checkoutActionPayload();
    });

    await useCheckoutGitActionsStore.getState().pullAndPush({ serverId, cwd });

    expect(order).toEqual(["pull", "push"]);
    expect(
      useCheckoutGitActionsStore.getState().getStatus({ serverId, cwd, actionId: "pull-and-push" }),
    ).toBe("success");
  });

  it("does not push when pull fails for pull-and-push", async () => {
    const client = installClient();
    vi.spyOn(client, "checkoutPull").mockResolvedValue(checkoutActionPayload("pull conflict"));
    const checkoutPush = vi
      .spyOn(client, "checkoutPush")
      .mockResolvedValue(checkoutActionPayload());

    await expect(
      useCheckoutGitActionsStore.getState().pullAndPush({ serverId, cwd }),
    ).rejects.toThrow("pull conflict");
    expect(checkoutPush).not.toHaveBeenCalled();
    expect(
      useCheckoutGitActionsStore.getState().getStatus({ serverId, cwd, actionId: "pull-and-push" }),
    ).toBe("idle");
  });

  it("surfaces push errors from pull-and-push after a successful pull", async () => {
    const client = installClient();
    vi.spyOn(client, "checkoutPull").mockResolvedValue(checkoutActionPayload());
    vi.spyOn(client, "checkoutPush").mockResolvedValue(checkoutActionPayload("push rejected"));

    await expect(
      useCheckoutGitActionsStore.getState().pullAndPush({ serverId, cwd }),
    ).rejects.toThrow("push rejected");
    expect(
      useCheckoutGitActionsStore.getState().getStatus({ serverId, cwd, actionId: "pull-and-push" }),
    ).toBe("idle");
  });

  it("refreshes git and GitHub state and reports success", async () => {
    const client = installClient();
    const checkoutRefresh = vi
      .spyOn(client, "checkoutRefresh")
      .mockResolvedValue(checkoutActionPayload());

    await useCheckoutGitActionsStore.getState().refresh({ serverId, cwd });

    expect(checkoutRefresh).toHaveBeenCalledWith(cwd);
    expect(
      useCheckoutGitActionsStore.getState().getStatus({ serverId, cwd, actionId: "refresh" }),
    ).toBe("success");
  });

  it("surfaces a refresh error and returns to idle", async () => {
    const client = installClient();
    vi.spyOn(client, "checkoutRefresh").mockResolvedValue(
      checkoutActionPayload("not a git repository"),
    );

    await expect(useCheckoutGitActionsStore.getState().refresh({ serverId, cwd })).rejects.toThrow(
      "not a git repository",
    );
    expect(
      useCheckoutGitActionsStore.getState().getStatus({ serverId, cwd, actionId: "refresh" }),
    ).toBe("idle");
  });

  it("tracks a clear-baseline RPC through pending and success", async () => {
    const deferred = createDeferred<Awaited<ReturnType<DaemonClient["clearCheckoutCheckpoint"]>>>();
    const client = installClient();
    const clearCheckoutCheckpoint = vi
      .spyOn(client, "clearCheckoutCheckpoint")
      .mockImplementation(() => deferred.promise);

    const clear = useCheckoutGitActionsStore.getState().clearCheckpoint({ serverId, cwd });
    expect(
      useCheckoutGitActionsStore
        .getState()
        .getStatus({ serverId, cwd, actionId: "clear-checkpoint" }),
    ).toBe("pending");

    deferred.resolve({ cwd, success: true, error: null, requestId: "request-1" });
    await clear;

    expect(clearCheckoutCheckpoint).toHaveBeenCalledWith(cwd);
    expect(
      useCheckoutGitActionsStore
        .getState()
        .getStatus({ serverId, cwd, actionId: "clear-checkpoint" }),
    ).toBe("success");
  });

  it("surfaces a clear-baseline error and returns to idle", async () => {
    const client = installClient();
    vi.spyOn(client, "clearCheckoutCheckpoint").mockResolvedValue({
      cwd,
      success: false,
      error: {
        code: "UNKNOWN",
        message: "baseline clear failed",
      },
      requestId: "request-1",
    });

    await expect(
      useCheckoutGitActionsStore.getState().clearCheckpoint({ serverId, cwd }),
    ).rejects.toThrow("baseline clear failed");
    expect(
      useCheckoutGitActionsStore
        .getState()
        .getStatus({ serverId, cwd, actionId: "clear-checkpoint" }),
    ).toBe("idle");
  });

  it("discards selected paths through the shared checkout action workflow", async () => {
    const client = installClient();
    const checkoutDiscardChanges = vi
      .spyOn(client, "checkoutDiscardChanges")
      .mockResolvedValue(checkoutActionPayload());

    await useCheckoutGitActionsStore
      .getState()
      .discardChanges({ serverId, cwd, paths: ["renamed.ts", "original.ts"] });

    expect(checkoutDiscardChanges).toHaveBeenCalledWith(cwd, {
      paths: ["renamed.ts", "original.ts"],
    });
    expect(
      useCheckoutGitActionsStore
        .getState()
        .getStatus({ serverId, cwd, actionId: "discard-changes" }),
    ).toBe("success");
  });

  for (const rpc of [
    {
      label: "forge",
      method: "checkoutForgeSetAutoMerge",
      feature: "checkoutForgeSetAutoMerge",
    },
    {
      label: "legacy GitHub",
      method: "checkoutGithubSetAutoMerge",
      feature: "checkoutGithubSetAutoMerge",
    },
  ] as const) {
    it(`enables PR auto-merge through the ${rpc.label} RPC`, async () => {
      const setAutoMerge = vi.fn(async () => ({
        cwd,
        enabled: true,
        success: true,
        error: null,
        requestId: "request-1",
      }));
      const client = installClient();
      vi.spyOn(client, rpc.method).mockImplementation(setAutoMerge);
      useSessionStore.getState().updateSessionServerInfo(serverId, {
        serverId,
        hostname: null,
        version: null,
        features: { [rpc.feature]: true },
      });

      await useCheckoutGitActionsStore
        .getState()
        .enablePrAutoMerge({ serverId, cwd, method: "squash" });

      expect(setAutoMerge).toHaveBeenCalledWith(cwd, {
        enabled: true,
        method: "squash",
      });
      expect(
        useCheckoutGitActionsStore
          .getState()
          .getStatus({ serverId, cwd, actionId: "enable-pr-auto-merge-squash" }),
      ).toBe("success");
    });

    it(`disables PR auto-merge through the ${rpc.label} RPC`, async () => {
      const setAutoMerge = vi.fn(async () => ({
        cwd,
        enabled: false,
        success: true,
        error: null,
        requestId: "request-1",
      }));
      const client = installClient();
      vi.spyOn(client, rpc.method).mockImplementation(setAutoMerge);
      useSessionStore.getState().updateSessionServerInfo(serverId, {
        serverId,
        hostname: null,
        version: null,
        features: { [rpc.feature]: true },
      });

      await useCheckoutGitActionsStore.getState().disablePrAutoMerge({ serverId, cwd });

      expect(setAutoMerge).toHaveBeenCalledWith(cwd, { enabled: false });
      expect(
        useCheckoutGitActionsStore
          .getState()
          .getStatus({ serverId, cwd, actionId: "disable-pr-auto-merge" }),
      ).toBe("success");
    });
  }

  it("does not call PR auto-merge RPCs when the daemon lacks the feature flag", async () => {
    const client = installClient();
    const checkoutForgeSetAutoMerge = vi
      .spyOn(client, "checkoutForgeSetAutoMerge")
      .mockResolvedValue({
        cwd,
        enabled: true,
        success: true,
        error: null,
        requestId: "request-1",
      });
    useSessionStore.getState().updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: null,
      features: {},
    });

    await expect(
      useCheckoutGitActionsStore.getState().enablePrAutoMerge({ serverId, cwd, method: "merge" }),
    ).rejects.toThrow("Update the host to use auto-merge actions.");

    expect(checkoutForgeSetAutoMerge).not.toHaveBeenCalled();
    expect(
      useCheckoutGitActionsStore
        .getState()
        .getStatus({ serverId, cwd, actionId: "enable-pr-auto-merge-merge" }),
    ).toBe("idle");
  });
});

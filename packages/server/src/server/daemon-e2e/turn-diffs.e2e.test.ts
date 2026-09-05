import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { WebSocket, type RawData } from "ws";
import { WSOutboundMessageSchema, type WSOutboundMessage } from "@getpaseo/protocol/messages";
import { createDaemonTestContext, type DaemonTestContext } from "../test-utils/index.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

async function connectRaw(port: number): Promise<WebSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  const ready = waitForMessage(
    socket,
    (message) =>
      message.type === "session" &&
      message.message.type === "status" &&
      message.message.payload.status === "server_info",
  );
  socket.send(
    JSON.stringify({
      type: "hello",
      clientId: "turn-diff-list-client",
      clientType: "cli",
      protocolVersion: 1,
    }),
  );
  await ready;
  return socket;
}

function waitForMessage(
  socket: WebSocket,
  predicate: (message: WSOutboundMessage) => boolean,
): Promise<WSOutboundMessage> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out waiting for daemon message"));
    }, 10_000);
    const onMessage = (data: RawData, isBinary: boolean) => {
      if (isBinary) return;
      const message = WSOutboundMessageSchema.parse(JSON.parse(data.toString()));
      if (!predicate(message)) return;
      cleanup();
      resolve(message);
    };
    const onClose = () => {
      cleanup();
      reject(new Error("Daemon socket closed before response"));
    };
    const cleanup = () => {
      clearTimeout(timeout);
      socket.off("message", onMessage);
      socket.off("close", onClose);
    };
    socket.on("message", onMessage);
    socket.on("close", onClose);
  });
}

function listTurns(socket: WebSocket, agentId: string, requestId: string) {
  const response = waitForMessage(
    socket,
    (message) =>
      message.type === "session" &&
      message.message.type === "agent.turns.list.response" &&
      message.message.payload.requestId === requestId,
  );
  socket.send(
    JSON.stringify({
      type: "session",
      message: { type: "agent.turns.list.request", agentId, requestId },
    }),
  );
  return response;
}

describe("daemon turn diff RPC", () => {
  let ctx: DaemonTestContext;
  let repo: string;

  beforeEach(async () => {
    ctx = await createDaemonTestContext();
    repo = realpathSync.native(mkdtempSync(join(tmpdir(), "turn-diff-daemon-")));
    mkdirSync(repo, { recursive: true });
    git(repo, ["init", "-b", "main"]);
    git(repo, ["config", "user.email", "test@getpaseo.com"]);
    git(repo, ["config", "user.name", "Paseo Test"]);
    writeFileSync(join(repo, "tracked.txt"), "initial\n");
    git(repo, ["add", "tracked.txt"]);
    git(repo, ["-c", "commit.gpgsign=false", "commit", "-m", "initial"]);
  });

  afterEach(async () => {
    await ctx.cleanup();
    rmSync(repo, { recursive: true, force: true });
  });

  test("lists persisted turns and removes them on agent hard delete", async () => {
    const agent = await ctx.client.createAgent({ provider: "codex", cwd: repo });
    await ctx.client.sendMessage(agent.id, "complete one turn");
    await ctx.client.waitForFinish(agent.id, 10_000);
    await ctx.daemon.daemon.agentManager.flush();
    const socket = await connectRaw(ctx.daemon.port);
    try {
      const listed = await listTurns(socket, agent.id, "list-before-delete");
      expect(listed.type).toBe("session");
      if (listed.type !== "session" || listed.message.type !== "agent.turns.list.response") {
        throw new Error("Expected agent turn list response");
      }
      expect(listed.message.payload).toMatchObject({
        agentId: agent.id,
        error: null,
        requestId: "list-before-delete",
        turns: [
          {
            turnId: "fake-turn-0",
            completedAt: expect.any(String),
            outcome: "completed",
            captureFailureReason: null,
            hasDiff: true,
          },
        ],
      });

      await ctx.client.deleteAgent(agent.id);
      const afterDelete = await listTurns(socket, agent.id, "list-after-delete");
      expect(afterDelete.type).toBe("session");
      if (
        afterDelete.type !== "session" ||
        afterDelete.message.type !== "agent.turns.list.response"
      ) {
        throw new Error("Expected agent turn list response after delete");
      }
      expect(afterDelete.message.payload).toEqual({
        agentId: agent.id,
        turns: [],
        error: null,
        requestId: "list-after-delete",
      });
    } finally {
      socket.close();
    }
  });
});

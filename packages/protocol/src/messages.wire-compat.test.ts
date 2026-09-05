import { describe, expect, test } from "vitest";
import { z } from "zod";
import {
  AgentSnapshotPayloadSchema,
  AgentTimelineItemPayloadSchema,
  AgentTurnsListRequestMessageSchema,
  AgentTurnsListResponseMessageSchema,
  CheckoutCheckpointClearRequestSchema,
  CheckoutCheckpointClearResponseSchema,
  CheckoutCheckpointCreateRequestSchema,
  CheckoutCheckpointCreateResponseSchema,
  CheckoutDiffUpdateSchema,
  CheckoutStatusResponseSchema,
  ServerInfoStatusPayloadSchema,
  SessionInboundMessageSchema,
  SessionOutboundMessageSchema,
  SubscribeCheckoutDiffRequestSchema,
  SubscribeCheckoutDiffResponseSchema,
  WSHelloMessageSchema,
} from "./messages.js";

// Subset-shaped stand-in for a pre-turn-diffs app: zod strips unknown object
// keys, which is the mechanism that lets old apps tolerate new fields.
const LegacyCheckoutStatusResponseSchema = z.object({
  type: z.literal("checkout_status_response"),
  payload: z.object({
    cwd: z.string(),
    isGit: z.boolean(),
    isPaseoOwnedWorktree: z.boolean(),
    error: z.unknown().nullable(),
    requestId: z.string(),
  }),
});

const PASEO_GIT_STATUS_PAYLOAD = {
  cwd: "/repo",
  error: null,
  requestId: "req-status-1",
  isGit: true,
  isPaseoOwnedWorktree: true,
  repoRoot: "/repo",
  mainRepoRoot: "/repo",
  currentBranch: "main",
  isDirty: true,
  baseRef: "origin/main",
  aheadBehind: { ahead: 0, behind: 0 },
  aheadOfOrigin: 0,
  behindOfOrigin: 0,
  hasRemote: true,
  remoteUrl: "git@github.com:getpaseo/paseo.git",
} as const;

const LegacySubAgentToolCallSchema = z.object({
  type: z.literal("tool_call"),
  callId: z.string(),
  name: z.string(),
  status: z.enum(["running", "completed", "failed", "canceled"]),
  error: z.unknown().nullable(),
  detail: z.object({
    type: z.literal("sub_agent"),
    subAgentType: z.string().optional(),
    description: z.string().optional(),
    log: z.string(),
    // Copied from v0.1.65-beta.3: actions was required even though the UI ignored it.
    actions: z.array(
      z.object({
        index: z.number().int().positive(),
        toolName: z.string(),
        summary: z.string().optional(),
      }),
    ),
  }),
});

const LegacyAgentCapabilityFlagsSchema = z.object({
  supportsStreaming: z.boolean(),
  supportsSessionPersistence: z.boolean(),
  supportsDynamicModes: z.boolean(),
  supportsMcpServers: z.boolean(),
  supportsReasoningStream: z.boolean(),
  supportsToolInvocations: z.boolean(),
});

const LegacyAgentSnapshotPayloadSchema = AgentSnapshotPayloadSchema.extend({
  capabilities: LegacyAgentCapabilityFlagsSchema,
});

describe("wire schema compatibility", () => {
  test("hello parses with and without the project update capability", () => {
    const legacy = WSHelloMessageSchema.parse({
      type: "hello",
      clientId: "legacy-client",
      clientType: "mobile",
      protocolVersion: 1,
    });
    const capable = WSHelloMessageSchema.parse({
      type: "hello",
      clientId: "capable-client",
      clientType: "mobile",
      protocolVersion: 1,
      capabilities: { project_updates: true },
    });

    expect([legacy, capable]).toEqual([
      {
        type: "hello",
        clientId: "legacy-client",
        clientType: "mobile",
        protocolVersion: 1,
      },
      {
        type: "hello",
        clientId: "capable-client",
        clientType: "mobile",
        protocolVersion: 1,
        capabilities: { project_updates: true },
      },
    ]);
  });

  test("timeline replacement invalidation is opt-in and carries no timeline rows", () => {
    expect(
      WSHelloMessageSchema.parse({
        type: "hello",
        clientId: "capable-client",
        clientType: "mobile",
        protocolVersion: 1,
        capabilities: { timeline_replacement_invalidation: true },
      }).capabilities,
    ).toEqual({ timeline_replacement_invalidation: true });

    expect(
      SessionOutboundMessageSchema.parse({
        type: "agent.timeline.replacement",
        payload: { agentId: "agent-1", epoch: "epoch-2" },
      }),
    ).toEqual({
      type: "agent.timeline.replacement",
      payload: { agentId: "agent-1", epoch: "epoch-2" },
    });
  });

  test("server info strips unknown legacy features while accepting former turn identity", () => {
    const parsed = ServerInfoStatusPayloadSchema.parse({
      status: "server_info",
      serverId: "legacy-server",
      features: {
        workspaceGithubClone: true,
        agentTurnIdentity: true,
      },
    });

    expect(parsed).toEqual({
      status: "server_info",
      serverId: "legacy-server",
      hostname: null,
      version: null,
      features: { agentTurnIdentity: true },
    });
  });

  test("assistant timeline message ids are optional on the wire", () => {
    expect(
      AgentTimelineItemPayloadSchema.parse({
        type: "assistant_message",
        text: "old daemon shape",
      }),
    ).toEqual({
      type: "assistant_message",
      text: "old daemon shape",
    });
    expect(
      AgentTimelineItemPayloadSchema.parse({
        type: "assistant_message",
        text: "new daemon shape",
        messageId: "msg-1",
      }),
    ).toEqual({
      type: "assistant_message",
      text: "new daemon shape",
      messageId: "msg-1",
    });
  });

  test("task progress fields are optional on the wire", () => {
    expect(
      AgentTimelineItemPayloadSchema.parse({
        type: "todo",
        items: [{ text: "Legacy task", completed: false }],
      }),
    ).toEqual({ type: "todo", items: [{ text: "Legacy task", completed: false }] });
    expect(
      AgentTimelineItemPayloadSchema.parse({
        type: "todo",
        items: [
          {
            id: "task-1",
            text: "Current task",
            activeForm: "Working on current task",
            status: "in_progress",
            completed: false,
          },
        ],
      }),
    ).toEqual({
      type: "todo",
      items: [
        {
          id: "task-1",
          text: "Current task",
          activeForm: "Working on current task",
          status: "in_progress",
          completed: false,
        },
      ],
    });
  });

  test("sub_agent tool-call payload still parses against the v0.1.65-beta.3 schema", () => {
    const parsed = LegacySubAgentToolCallSchema.parse({
      type: "tool_call",
      callId: "call-sub-agent-1",
      name: "Task",
      status: "completed",
      error: null,
      detail: {
        type: "sub_agent",
        subAgentType: "Explore",
        description: "Inspect repository structure",
        childSessionId: "child-session-1",
        log: "[Read] README.md",
        actions: [],
      },
    });

    expect(parsed.detail.actions).toEqual([]);
  });

  test("old clients parse agent snapshots with rewind capabilities", () => {
    const parsed = LegacyAgentSnapshotPayloadSchema.parse({
      id: "agent-1",
      provider: "claude",
      cwd: "/tmp/project",
      model: null,
      thinkingOptionId: null,
      effectiveThinkingOptionId: null,
      createdAt: "2026-05-23T00:00:00.000Z",
      updatedAt: "2026-05-23T00:00:00.000Z",
      lastUserMessageAt: null,
      status: "idle",
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: true,
        supportsMcpServers: true,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
        supportsRewindConversation: true,
        supportsRewindFiles: true,
        supportsRewindBoth: true,
      },
      currentModeId: null,
      availableModes: [],
      pendingPermissions: [],
      persistence: null,
      title: null,
      labels: {},
    });

    expect(parsed.capabilities).toEqual({
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    });
  });

  test("old app parses checkout status carrying a checkpoint baseline", () => {
    const parsed = LegacyCheckoutStatusResponseSchema.parse({
      type: "checkout_status_response",
      payload: {
        ...PASEO_GIT_STATUS_PAYLOAD,
        checkpointBaseline: { treeOid: "a".repeat(40), capturedAt: "2026-08-23T00:00:00.000Z" },
      },
    });

    expect(parsed.payload).not.toHaveProperty("checkpointBaseline");
  });

  test("new app parses checkout status with and without a checkpoint baseline", () => {
    const withoutBaseline = CheckoutStatusResponseSchema.parse({
      type: "checkout_status_response",
      payload: PASEO_GIT_STATUS_PAYLOAD,
    });
    expect(withoutBaseline.payload).not.toHaveProperty("checkpointBaseline");

    const withBaseline = CheckoutStatusResponseSchema.parse({
      type: "checkout_status_response",
      payload: {
        ...PASEO_GIT_STATUS_PAYLOAD,
        checkpointBaseline: { treeOid: "b".repeat(40), capturedAt: "2026-08-23T01:00:00.000Z" },
      },
    });
    expect(withBaseline.payload.checkpointBaseline).toEqual({
      treeOid: "b".repeat(40),
      capturedAt: "2026-08-23T01:00:00.000Z",
    });
  });

  test("new daemon parses old subscribe compare modes and new checkpoint/turn modes", () => {
    const uncommitted = SubscribeCheckoutDiffRequestSchema.parse({
      type: "subscribe_checkout_diff_request",
      subscriptionId: "sub-0",
      cwd: "/repo",
      compare: { mode: "uncommitted", baseRef: "origin/main", ignoreWhitespace: true },
      requestId: "req-0",
    });
    expect(uncommitted.compare).toEqual({
      mode: "uncommitted",
      baseRef: "origin/main",
      ignoreWhitespace: true,
    });

    const base = SubscribeCheckoutDiffRequestSchema.parse({
      type: "subscribe_checkout_diff_request",
      subscriptionId: "sub-1",
      cwd: "/repo",
      compare: { mode: "base", baseRef: "origin/main", ignoreWhitespace: true },
      requestId: "req-1",
    });
    expect(base.compare).toEqual({
      mode: "base",
      baseRef: "origin/main",
      ignoreWhitespace: true,
    });

    const checkpoint = SubscribeCheckoutDiffRequestSchema.parse({
      type: "subscribe_checkout_diff_request",
      subscriptionId: "sub-2",
      cwd: "/repo",
      compare: { mode: "checkpoint", treeOid: "c".repeat(40) },
      requestId: "req-2",
    });
    expect(checkpoint.compare).toEqual({ mode: "checkpoint", treeOid: "c".repeat(40) });

    const turnLatest = SubscribeCheckoutDiffRequestSchema.parse({
      type: "subscribe_checkout_diff_request",
      subscriptionId: "sub-3",
      cwd: "/repo",
      compare: { mode: "turn", agentId: "agent-1" },
      requestId: "req-3",
    });
    expect(turnLatest.compare).toEqual({ mode: "turn", agentId: "agent-1" });

    const turnPinned = SubscribeCheckoutDiffRequestSchema.parse({
      type: "subscribe_checkout_diff_request",
      subscriptionId: "sub-4",
      cwd: "/repo",
      compare: { mode: "turn", agentId: "agent-1", turnId: "turn-9" },
      requestId: "req-4",
    });
    expect(turnPinned.compare.turnId).toBe("turn-9");

    expect(() =>
      SubscribeCheckoutDiffRequestSchema.parse({
        type: "subscribe_checkout_diff_request",
        subscriptionId: "sub-invalid",
        cwd: "/repo",
        compare: { mode: "turn" },
        requestId: "req-invalid",
      }),
    ).toThrow();
  });

  test("checkout diff subscriptions accept optional turn state and resolved base tree fields", () => {
    const active = SubscribeCheckoutDiffResponseSchema.parse({
      type: "subscribe_checkout_diff_response",
      payload: {
        subscriptionId: "sub-turn",
        cwd: "/repo",
        files: [],
        error: null,
        baseTreeOid: "a".repeat(40),
        turnState: "active",
        requestId: "req-turn",
      },
    });
    expect(active.payload.baseTreeOid).toBe("a".repeat(40));
    expect(active.payload.turnState).toBe("active");

    const future = SubscribeCheckoutDiffResponseSchema.parse({
      type: "subscribe_checkout_diff_response",
      payload: {
        subscriptionId: "sub-turn-future",
        cwd: "/repo",
        files: [],
        error: null,
        turnState: "some-future-state",
        requestId: "req-turn-future",
      },
    });
    expect(future.payload.turnState).toBe("some-future-state");

    const update = CheckoutDiffUpdateSchema.parse({
      type: "checkout_diff_update",
      payload: {
        subscriptionId: "sub-checkpoint",
        cwd: "/repo",
        files: [],
        error: null,
        baseTreeOid: "b".repeat(40),
      },
    });
    expect(update.payload.baseTreeOid).toBe("b".repeat(40));
  });

  test("checkpoint create request/response round-trip the envelope shape", () => {
    const request = CheckoutCheckpointCreateRequestSchema.parse({
      type: "checkout.checkpoint.create.request",
      cwd: "/repo",
      requestId: "req-5",
    });
    expect(request).toEqual({
      type: "checkout.checkpoint.create.request",
      cwd: "/repo",
      requestId: "req-5",
    });

    const capturedAt = "2026-08-23T02:00:00.000Z";
    const response = CheckoutCheckpointCreateResponseSchema.parse({
      type: "checkout.checkpoint.create.response",
      payload: {
        cwd: "/repo",
        treeOid: "c".repeat(40),
        capturedAt,
        error: null,
        requestId: "req-5",
      },
    });
    expect(response.payload).toEqual({
      cwd: "/repo",
      treeOid: "c".repeat(40),
      capturedAt,
      error: null,
      requestId: "req-5",
    });

    const failure = CheckoutCheckpointCreateResponseSchema.parse({
      type: "checkout.checkpoint.create.response",
      payload: {
        cwd: "/repo",
        treeOid: null,
        capturedAt: null,
        error: { code: "NOT_GIT_REPO", message: "not a git repo" },
        requestId: "req-5",
      },
    });
    expect(failure.payload.error?.code).toBe("NOT_GIT_REPO");
  });

  test("checkpoint clear request/response round-trip through the session unions", () => {
    const request = CheckoutCheckpointClearRequestSchema.parse({
      type: "checkout.checkpoint.clear.request",
      cwd: "/repo",
      requestId: "req-clear",
    });
    expect(SessionInboundMessageSchema.parse(request)).toEqual(request);

    const response = CheckoutCheckpointClearResponseSchema.parse({
      type: "checkout.checkpoint.clear.response",
      payload: {
        cwd: "/repo",
        success: true,
        error: null,
        requestId: "req-clear",
      },
    });
    expect(SessionOutboundMessageSchema.parse(response)).toEqual(response);
  });

  test("agent turns list accepts open outcome strings old apps cannot anticipate", () => {
    const request = AgentTurnsListRequestMessageSchema.parse({
      type: "agent.turns.list.request",
      agentId: "agent-1",
      requestId: "req-6",
    });
    expect(request.agentId).toBe("agent-1");

    const response = AgentTurnsListResponseMessageSchema.parse({
      type: "agent.turns.list.response",
      payload: {
        agentId: "agent-1",
        turns: [
          {
            turnRecordId: "record-1",
            turnId: "turn-9",
            startedAt: "2026-08-23T00:00:00.000Z",
            completedAt: "2026-08-23T00:01:00.000Z",
            outcome: "completed",
            captureFailureReason: null,
            hasDiff: true,
          },
          {
            turnRecordId: "record-2",
            turnId: null,
            startedAt: "2026-08-23T00:02:00.000Z",
            completedAt: null,
            outcome: "some-future-outcome",
            captureFailureReason: "timeout_queued",
            hasDiff: false,
          },
        ],
        error: null,
        requestId: "req-6",
      },
    });
    expect(response.payload.turns[1]?.outcome).toBe("some-future-outcome");
  });

  test("server info retains the checkpoint and turn-diff feature flags", () => {
    const parsed = ServerInfoStatusPayloadSchema.parse({
      status: "server_info",
      serverId: "server-1",
      features: { checkoutCheckpoints: true, turnDiffs: true, turnDiffHistory: true },
    });

    expect(parsed.features).toEqual({
      checkoutCheckpoints: true,
      turnDiffs: true,
      turnDiffHistory: true,
    });
  });

  test("notification timeline items parse their level and message", () => {
    expect(
      AgentTimelineItemPayloadSchema.parse({
        type: "notification",
        level: "warning",
        message: "Command blocked by user",
      }),
    ).toEqual({
      type: "notification",
      level: "warning",
      message: "Command blocked by user",
    });
  });
});

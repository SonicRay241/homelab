import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model } from "@mariozechner/pi-ai";
import type { AssistantConfig } from "../src/config.ts";
import { COMPACTION_PREFIX } from "../src/compaction.ts";
import { HandoffStore } from "../src/handoffs.ts";
import {
  ChatCompletionStream,
  chatCompletionShape,
  chatRequestToResponses,
  convertInput,
  extractClientTools,
} from "../src/openai.ts";
import { runResponse } from "../src/runner.ts";
import { mcpConfigTools, McpRegistry, userMcpDir } from "../src/mcp.ts";
import { SessionStore } from "../src/sessions.ts";

const captured: Record<string, unknown>[] = [];
type BackendMode = "text" | "tool" | "reasoning" | "server-tool";
let backendMode: BackendMode = "text";

function chunk(value: unknown): string {
  return `data: ${JSON.stringify(value)}\n\n`;
}

function delta(value: Record<string, unknown>, finish: string | null = null, usage?: Record<string, unknown>): string {
  return chunk({
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: 0,
    model: "fake",
    choices: [{ index: 0, delta: value, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  });
}

const backend = Bun.serve({
  port: 0,
  async fetch(req) {
    if (new URL(req.url).pathname !== "/v1/chat/completions") return new Response("not found", { status: 404 });
    const request = (await req.json()) as Record<string, unknown>;
    captured.push(request);
    const usage = { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 };
    const parts: string[] = [];
    if (JSON.stringify(request).includes("compress conversation context")) {
      parts.push(delta({ content: "SUMMARY" }));
      parts.push(delta({}, "stop", usage));
    } else if (backendMode === "tool") {
      parts.push(
        delta({
          tool_calls: [
            { index: 0, id: "call_new", type: "function", function: { name: "bash", arguments: '{"command":"ls"}' } },
          ],
        }),
      );
      parts.push(delta({}, "tool_calls", usage));
    } else if (backendMode === "reasoning") {
      parts.push(delta({ reasoning_content: "think " }));
      parts.push(delta({ reasoning_content: "more" }));
      parts.push(delta({ content: "answer" }));
      parts.push(delta({}, "stop", usage));
    } else if (backendMode === "server-tool") {
      if (JSON.stringify(request).includes("SKILL BODY MARKER")) {
        parts.push(delta({ content: "applied" }));
        parts.push(delta({}, "stop", usage));
      } else {
        parts.push(
          delta({
            tool_calls: [
              {
                index: 0,
                id: "srv_call",
                type: "function",
                function: { name: "server_skill_read", arguments: '{"name":"deploy"}' },
              },
            ],
          }),
        );
        parts.push(delta({}, "tool_calls", usage));
      }
    } else {
      parts.push(delta({ content: "ok" }));
      parts.push(delta({}, "stop", usage));
    }
    parts.push("data: [DONE]\n\n");
    return new Response(parts.join(""), { headers: { "content-type": "text/event-stream" } });
  },
});

const model: Model<"openai-completions"> = {
  id: "fake",
  name: "fake",
  api: "openai-completions",
  provider: "assistant-backend",
  baseUrl: `http://127.0.0.1:${backend.port}/v1`,
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 8_192,
  compat: {
    supportsStore: false,
    supportsDeveloperRole: false,
    supportsReasoningEffort: false,
    supportsUsageInStreaming: true,
    maxTokensField: "max_tokens",
    requiresToolResultName: false,
    requiresAssistantAfterToolResult: false,
    requiresThinkingAsText: false,
    supportsStrictMode: false,
    thinkingFormat: "openai",
  },
};

const dirs: string[] = [];
const stores: (SessionStore | HandoffStore)[] = [];

async function setup(): Promise<{ config: AssistantConfig; sessions: SessionStore; handoffs: HandoffStore }> {
  const root = await mkdtemp(join(tmpdir(), "assistant-chat-"));
  dirs.push(root);
  const agentDir = join(root, "agent");
  const sessions = new SessionStore(join(agentDir, "sessions.db"));
  const handoffs = new HandoffStore(join(agentDir, "handoffs.db"));
  stores.push(sessions, handoffs);
  const config: AssistantConfig = {
    port: 8787,
    hostname: "0.0.0.0",
    apiUrl: `http://127.0.0.1:${backend.port}/v1`,
    apiKey: "test",
    modelId: "fake",
    modelIds: ["fake"],
    contextWindow: 128_000,
    maxTokens: 8_192,
    vision: false,
    maxInputTokens: 0,
    compactionThreshold: 1,
    autoCompact: true,
    compactionKeepTurns: 6,
    compactionModel: "",
    rawLogTurns: 250,
    memoryLimits: { memory: 2_200, user: 1_375 },
    basedir: root,
    agentsDir: join(root, "agents"),
    agentDir,
    agentId: "default",
    allowedUsers: [],
    deniedUsers: [],
    allowUserMcp: false,
    allowAgentMcp: false,
    agentMcpAllowedUsers: [],
    userMcpAllowedUsers: [],
    agentsAllowlist: [],
    toolScope: { shell: "high", allow: [], deny: [], mcpDeny: [] },
    otel: null,
    reasoningEffort: "off",
    allowedReasoningEfforts: [],
    infisical: {
      baseUrl: "https://secrets.example",
      clientId: "id",
      clientSecret: "secret",
      projectId: "project",
      environment: "prod",
      secretPath: "/",
    },
    refreshMs: 60_000,
    staticKeys: new Map(),
  };
  return { config, sessions, handoffs };
}

/** Runs a chat completion and returns the raw SSE payload lines. */
async function streamChat(
  config: AssistantConfig,
  sessions: SessionStore,
  handoffs: HandoffStore,
  messages: unknown[],
  includeUsage = false,
): Promise<string[]> {
  const body = chatRequestToResponses({ model: "default", messages, stream: true });
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const sink = new ChatCompletionStream(controller, includeUsage);
      try {
        await runResponse({
          config,
          model,
          requestedModel: "default",
          userId: "alice",
          userHash: "hash",
          sessionStore: sessions,
          handoffStore: handoffs,
          agentIds: ["default"],
          knownUsers: [],
                    body,
          trace: "no",
          sse: sink,
        });
      } finally {
        sink.close();
      }
    },
  });
  const text = await new Response(stream).text();
  return text.split("\n\n").filter(Boolean);
}

afterAll(() => backend.stop(true));

afterEach(async () => {
  backendMode = "text";
  for (const store of stores.splice(0)) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("chatRequestToResponses", () => {
  it("converts chat messages, tool calls, tool results, images and max_tokens", () => {
    const body = chatRequestToResponses({
      model: "default",
      max_tokens: 200,
      tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
      messages: [
        { role: "system", content: "Be terse." },
        {
          role: "user",
          content: [
            { type: "text", text: "what is this?" },
            { type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } },
          ],
        },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "call_1", type: "function", function: { name: "lookup", arguments: '{"q":"x"}' } },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: "result" },
      ],
    });

    expect(body.max_output_tokens).toBe(200);
    expect(extractClientTools(body.tools).map((tool) => tool.name)).toEqual(["lookup"]);

    const converted = convertInput(body.input);
    expect(converted.instructions).toEqual(["Be terse."]);
    expect(converted.messages.map((message) => message.role)).toEqual(["user", "assistant", "toolResult"]);

    const [user, assistant] = converted.messages;
    if (user?.role !== "user" || !Array.isArray(user.content)) throw new Error("expected user parts");
    expect(user.content.map((part) => part.type)).toEqual(["text", "image"]);
    if (assistant?.role !== "assistant") throw new Error("expected assistant");
    expect(assistant.content[0]).toMatchObject({ type: "toolCall", id: "call_1", name: "lookup" });
  });

  it("drops empty content but keeps tool-call-only assistant turns", () => {
    const body = chatRequestToResponses({
      messages: [
        { role: "user", content: "" },
        { role: "assistant", content: "", tool_calls: [{ id: "c1", function: { name: "f", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: "ok" },
      ],
    });
    expect(body.input).toEqual([
      { type: "function_call", call_id: "c1", name: "f", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "ok" },
    ]);
  });

  it("never continues a stored session: chat clients replay the transcript", () => {
    const body = chatRequestToResponses({
      previous_response_id: "resp_old",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(body.previous_response_id).toBeUndefined();
  });
});

describe("chatCompletionShape", () => {
  it("projects text, client tool calls and usage into a chat completion", () => {
    const response = {
      id: "resp_abc",
      created_at: 42,
      status: "completed",
      model: "default",
      output: [
        {
          id: "msg_1",
          type: "message",
          status: "completed",
          role: "assistant",
          content: [{ type: "output_text", text: "hi", annotations: [] }],
        },
        { id: "fc_1", type: "function_call", status: "completed", call_id: "call_1", name: "lookup", arguments: '{"q":"x"}' },
      ],
      usage: {
        input_tokens: 10,
        input_tokens_details: { cached_tokens: 2 },
        output_tokens: 3,
        output_tokens_details: { reasoning_tokens: 1 },
        total_tokens: 13,
      },
    };

    expect(chatCompletionShape(response, "fallback")).toEqual({
      id: "chatcmpl-abc",
      object: "chat.completion",
      created: 42,
      model: "default",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: "hi",
            tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup", arguments: '{"q":"x"}' } }],
          },
          finish_reason: "tool_calls",
          logprobs: null,
        },
      ],
      usage: {
        prompt_tokens: 10,
        completion_tokens: 3,
        total_tokens: 13,
        prompt_tokens_details: { cached_tokens: 2 },
        completion_tokens_details: { reasoning_tokens: 1 },
      },
    });
  });
});

describe("ChatCompletionStream", () => {
  it("translates text and client tool calls, then emits finish, usage and [DONE]", async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
    const sink = new ChatCompletionStream(controller, true);

    sink.send("response.created", { response: { id: "resp_1", model: "default" } });
    sink.send("response.output_text.delta", { delta: "hello" });
    sink.send("response.output_item.added", {
      output_index: 1,
      item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "lookup" },
    });
    sink.send("response.function_call_arguments.delta", { output_index: 1, delta: '{"q":"x"}' });
    sink.send("response.output_text.delta", { delta: " world" });
    sink.send("response.completed", {
      response: { usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } },
    });
    sink.close();

    const text = await new Response(stream).text();
    const data = text
      .split("\n\n")
      .filter(Boolean)
      .map((line) => line.replace(/^data: /, ""));

    expect(data.at(-1)).toBe("[DONE]");
    const events = data.slice(0, -1).map((line) => JSON.parse(line) as Record<string, any>);
    const choice = (index: number): Record<string, any> => events[index]!.choices[0];

    expect(events[0]).toMatchObject({
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      model: "default",
      choices: [{ index: 0, delta: { role: "assistant", content: "" } }],
    });
    expect(choice(1).delta).toEqual({ content: "hello" });
    expect(choice(2).delta.tool_calls[0]).toEqual({
      index: 0,
      id: "call_1",
      type: "function",
      function: { name: "lookup", arguments: "" },
    });
    expect(choice(3).delta).toEqual({ tool_calls: [{ index: 0, function: { arguments: '{"q":"x"}' } }] });
    expect(choice(4).delta).toEqual({ content: " world" });
    expect(choice(5)).toMatchObject({ delta: {}, finish_reason: "tool_calls" });
    expect(events[6]).toMatchObject({
      choices: [],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    });
  });

  it("omits usage unless stream_options.include_usage is set", async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
    const sink = new ChatCompletionStream(controller);
    sink.send("response.created", { response: { id: "resp_1", model: "default" } });
    sink.send("response.completed", { response: { usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } } });
    sink.close();
    const text = await new Response(stream).text();
    expect(text).not.toContain('"usage"');
  });
});

describe("chat completions through runResponse", () => {
  it("does not merge stored sessions into a replayed conversation", async () => {
    const { config, sessions, handoffs } = await setup();
    await streamChat(config, sessions, handoffs, [{ role: "user", content: "hi" }]);
    await streamChat(config, sessions, handoffs, [
      { role: "user", content: "hi" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "again" },
    ]);

    const second = captured.at(-1);
    if (!second || !Array.isArray(second.messages)) throw new Error("expected backend messages");
    const conversation = (second.messages as Record<string, unknown>[])
      .filter((message) => message.role === "user" || message.role === "assistant")
      .map((message) => [message.role, message.content]);
    expect(conversation).toEqual([
      ["user", "hi"],
      ["assistant", "ok"],
      ["user", "again"],
    ]);
  });

  it("streams the chat chunk shape from a full run", async () => {
    const { config, sessions, handoffs } = await setup();
    const lines = await streamChat(config, sessions, handoffs, [{ role: "user", content: "hi" }], true);
    const data = lines.map((line) => line.replace(/^data: /, ""));
    expect(data[0]).toContain('"object":"chat.completion.chunk"');
    expect(data.join("\n")).toContain('"content":"ok"');
    expect(data.join("\n")).toContain('"finish_reason":"stop"');
    expect(data.at(-1)).toBe("[DONE]");
  });
});

describe("reasoning streaming", () => {
  it("emits reasoning items and reasoning_content for chat clients", async () => {
    const { config, sessions, handoffs } = await setup();
    backendMode = "reasoning";
    const events: { type: string; [key: string]: unknown }[] = [];
    const response = await runResponse({
      config,
      model,
      requestedModel: "default",
      userId: "alice",
      userHash: "hash",
      sessionStore: sessions,
      handoffStore: handoffs,
      agentIds: ["default"],
      knownUsers: [],
            body: { input: "hi" },
      trace: "no",
      sse: {
        send: (type, payload) => events.push({ type, ...payload }),
        close: () => {},
      },
    });

    const deltas = events.filter((event) => event.type === "response.reasoning_summary_text.delta");
    expect(deltas.map((event) => event.delta)).toEqual(["think ", "more"]);
    expect(events.some((event) => event.type === "response.reasoning_summary_text.done")).toBe(true);

    const output = Array.isArray(response.output) ? (response.output as Record<string, unknown>[]) : [];
    expect(output[0]).toMatchObject({
      type: "reasoning",
      summary: [{ type: "summary_text", text: "think more" }],
    });
    expect(output[1]).toMatchObject({ type: "message", content: [{ type: "output_text", text: "answer" }] });

    const chat = chatCompletionShape(response, "default") as {
      choices: { message: Record<string, unknown> }[];
    };
    expect(chat.choices[0]?.message.reasoning_content).toBe("think more");
  });

  it("streams reasoning_content chunks for streamed chat completions", async () => {
    const { config, sessions, handoffs } = await setup();
    backendMode = "reasoning";
    const lines = await streamChat(config, sessions, handoffs, [{ role: "user", content: "hi" }]);
    const text = lines.join("\n");
    expect(text).toContain('"reasoning_content":"think "');
    expect(text).toContain('"reasoning_content":"more"');
    expect(text).toContain('"content":"answer"');
  });
});

describe("persisted compaction", () => {
  const longText = (text: string) => `${text} ${"x".repeat(2_000)}`;

  it("creates one entry, then reuses it and keeps the last turn verbatim", async () => {
    const { config, sessions, handoffs } = await setup();
    config.contextWindow = 500;
    config.compactionThreshold = 0.5;
    config.compactionKeepTurns = 1;
    config.autoCompact = true;

    const baseMessages = [
      { role: "user", content: longText("u1") },
      { role: "assistant", content: "a1" },
      { role: "user", content: longText("u2") },
      { role: "assistant", content: "a2" },
      { role: "user", content: longText("u3") },
      { role: "assistant", content: "a3" },
      { role: "user", content: longText("u4") },
    ];
    const options = {
      config,
      model,
      requestedModel: "default",
      userId: "alice",
      userHash: "hash",
      sessionStore: sessions,
      handoffStore: handoffs,
      agentIds: ["default"],
      knownUsers: [],
            trace: "no" as const,
      replay: true,
    };

    const first = await runResponse({
      ...options,
      body: chatRequestToResponses({ model: "default", messages: baseMessages }),
    });
    const firstRequest = captured.at(-1)!;
    const sent = firstRequest.messages as Record<string, unknown>[];
    expect(sent.map((message) => message.role)).toEqual(["system", "user", "user"]);
    expect(String(sent[1]?.content)).toContain(COMPACTION_PREFIX);
    expect(String(sent[1]?.content)).toContain("SUMMARY");
    expect(String(sent[2]?.content)).toContain("u4");
    expect(String(sent[2]?.content)).not.toContain("u3");

    const conversationId = String(first.id);
    const entry = sessions.latestCompaction(conversationId, "hash");
    expect(entry).toMatchObject({ summary: "SUMMARY", coveredTurns: 3, keepTurns: 1, summarizedMessages: 6 });

    const stored = sessions.get(conversationId, "hash")?.messages ?? [];
    expect(stored.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(JSON.stringify(stored)).not.toContain(COMPACTION_PREFIX);

    // Next turn: below the threshold, so the stored summary is reused verbatim.
    config.contextWindow = 1_000_000;
    config.compactionThreshold = 1;
    const replay = [
      ...baseMessages,
      { role: "assistant", content: "ok" },
      { role: "user", content: longText("u5") },
    ];
    const second = await runResponse({
      ...options,
      body: chatRequestToResponses({ model: "default", messages: replay }),
    });
    const secondRequest = captured.at(-1)!;
    const secondSent = secondRequest.messages as Record<string, unknown>[];
    expect(secondSent.map((message) => message.role)).toEqual(["system", "user", "user", "assistant", "user"]);
    expect(String(secondSent[1]?.content)).toContain("SUMMARY");
    expect(String(secondSent[2]?.content)).toContain("u4");
    expect(String(secondSent[4]?.content)).toContain("u5");

    expect(sessions.latestCompaction(conversationId, "hash")?.id).toBe(entry?.id);
    expect(sessions.get(String(second.id), "hash")?.conversationId).toBe(conversationId);
  });
});

describe("request-level compaction", () => {
  it("honors context_management.compact_threshold over the agent default", async () => {
    const { config, sessions, handoffs } = await setup();
    config.contextWindow = 1_000_000;
    config.compactionThreshold = 0;
    config.compactionKeepTurns = 1;
    const longText = (text: string) => `${text} ${"x".repeat(2_000)}`;
    const input = [
      { role: "user", content: longText("u1") },
      { role: "assistant", content: "a1" },
      { role: "user", content: longText("u2") },
      { role: "assistant", content: "a2" },
      { role: "user", content: longText("u3") },
    ];
    const response = await runResponse({
      config,
      model,
      requestedModel: "default",
      userId: "alice",
      userHash: "hash",
      sessionStore: sessions,
      handoffStore: handoffs,
      agentIds: ["default"],
      knownUsers: [],
            trace: "no",
      replay: true,
      body: {
        input,
        context_management: [{ type: "compaction", compact_threshold: 250 }],
      },
    });
    expect(sessions.latestCompaction(String(response.id), "hash")).not.toBeNull();
  });
});

describe("server-side compaction item", () => {
  it("returns an encrypted compaction item that replays into the next request", async () => {
    const { config, sessions, handoffs } = await setup();
    config.contextWindow = 1_000_000;
    config.compactionThreshold = 0;
    config.compactionKeepTurns = 1;
    const longText = (text: string) => `${text} ${"x".repeat(2_000)}`;
    const input = [
      { type: "message", role: "user", content: longText("u1") },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "a1" }] },
      { type: "message", role: "user", content: longText("u2") },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "a2" }] },
      { type: "message", role: "user", content: longText("u3") },
    ];
    const first = await runResponse({
      config,
      model,
      requestedModel: "default",
      userId: "alice",
      userHash: "hash",
      sessionStore: sessions,
      handoffStore: handoffs,
      agentIds: ["default"],
      knownUsers: [],
            trace: "no",
      replay: true,
      body: { input, context_management: [{ type: "compaction", compact_threshold: 250 }] },
    });
    const output = first.output as Record<string, unknown>[];
    const item = output.find((entry) => entry.type === "compaction");
    expect(item).toBeDefined();
    expect(typeof item?.encrypted_content).toBe("string");

    const replay = await runResponse({
      config,
      model,
      requestedModel: "default",
      userId: "alice",
      userHash: "hash",
      sessionStore: sessions,
      handoffStore: handoffs,
      agentIds: ["default"],
      knownUsers: [],
            trace: "no",
      body: { input: [...output, { type: "message", role: "user", content: "and now?" }] },
    });
    const sent = captured.at(-1)?.messages as Record<string, unknown>[];
    expect(String(sent[1]?.content)).toContain(COMPACTION_PREFIX);
    expect(String(sent[1]?.content)).toContain("SUMMARY");
    expect(replay.id).toBeTruthy();
  });
});

describe("explicit compaction trigger", () => {
  it("returns only a compaction item for a trailing compaction_trigger", async () => {
    const { config, sessions, handoffs } = await setup();
    config.contextWindow = 1_000_000;
    config.compactionThreshold = 0;
    config.compactionKeepTurns = 2;
    const longText = (text: string) => `${text} ${"x".repeat(2_000)}`;
    const response = await runResponse({
      config,
      model,
      requestedModel: "default",
      userId: "alice",
      userHash: "hash",
      sessionStore: sessions,
      handoffStore: handoffs,
      agentIds: ["default"],
      knownUsers: [],
            trace: "no",
      body: {
        stream: true,
        store: false,
        input: [
          { type: "message", role: "user", content: longText("u1") },
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "a1" }] },
          { type: "message", role: "user", content: longText("u2") },
          { type: "compaction_trigger" },
        ],
      },
    });
    const output = response.output as Record<string, unknown>[];
    expect(output.map((item) => item.type)).toEqual(["compaction"]);
    expect(typeof output[0]?.encrypted_content).toBe("string");
    const sent = captured.at(-1)?.messages as Record<string, unknown>[];
    expect(JSON.stringify(sent)).toContain("compress conversation context");
  });

  it("compacts even when auto-compaction is disabled", async () => {
    const { config, sessions, handoffs } = await setup();
    config.autoCompact = false;
    config.compactionThreshold = 0;
    const response = await runResponse({
      config,
      model,
      requestedModel: "default",
      userId: "alice",
      userHash: "hash",
      sessionStore: sessions,
      handoffStore: handoffs,
      agentIds: ["default"],
      knownUsers: [],
            trace: "no",
      body: {
        store: false,
        input: [
          { type: "message", role: "user", content: "u1" },
          { type: "compaction_trigger" },
        ],
      },
    });
    const output = response.output as Record<string, unknown>[];
    expect(output.map((item) => item.type)).toEqual(["compaction"]);
  });
});

describe("raw log retention", () => {
  it("archives summarized turns and keeps the recent raw transcript", async () => {
    const { config, sessions, handoffs } = await setup();
    config.contextWindow = 500;
    config.compactionThreshold = 0.5;
    config.compactionKeepTurns = 1;
    config.rawLogTurns = 1;
    config.autoCompact = true;

    const longText = (text: string) => `${text} ${"x".repeat(2_000)}`;
    const messages = [
      { role: "user", content: longText("u1") },
      { role: "assistant", content: "a1" },
      { role: "user", content: longText("u2") },
      { role: "assistant", content: "a2" },
      { role: "user", content: longText("u3") },
      { role: "assistant", content: "a3" },
      { role: "user", content: longText("u4") },
    ];
    const response = await runResponse({
      config,
      model,
      requestedModel: "default",
      userId: "alice",
      userHash: "hash",
      sessionStore: sessions,
      handoffStore: handoffs,
      agentIds: ["default"],
      knownUsers: [],
            trace: "no",
      replay: true,
      body: chatRequestToResponses({ model: "default", messages }),
    });

    const conversationId = String(response.id);
    expect(sessions.conversationMeta(conversationId, "hash")).toMatchObject({ archivedTurns: 3 });
    expect(sessions.latestCompaction(conversationId, "hash")?.coveredTurns).toBe(0);
    const stored = sessions.get(conversationId, "hash")?.messages ?? [];
    expect(stored.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(JSON.stringify(stored)).toContain("u4");
    expect(JSON.stringify(stored)).not.toContain("u3");

    const document = join(config.agentDir, "user-hash", "documents", `${conversationId}.md`);
    expect(await Bun.file(document).exists()).toBe(true);
    const text = await Bun.file(document).text();
    expect(text).toContain("u1");
    expect(text).toContain("u3");
    expect(text).not.toContain("u4");

    const replay = [
      ...messages,
      { role: "assistant", content: "ok" },
      { role: "user", content: longText("u5") },
    ];
    const second = await runResponse({
      config,
      model,
      requestedModel: "default",
      userId: "alice",
      userHash: "hash",
      sessionStore: sessions,
      handoffStore: handoffs,
      agentIds: ["default"],
      knownUsers: [],
            trace: "no",
      replay: true,
      body: chatRequestToResponses({ model: "default", messages: replay }),
    });
    expect(sessions.get(String(second.id), "hash")?.conversationId).toBe(conversationId);
  });
});

describe("replayed transcripts", () => {
  it("restores server tool traffic when a Responses client replays the visible transcript", async () => {
    const { config, sessions, handoffs } = await setup();
    await mkdir(join(config.agentDir, "users", "alice", "skill"), { recursive: true });
    await writeFile(
      join(config.agentDir, "users", "alice", "skill", "deploy.md"),
      "# Deploy\n\nRun the compose file.\n\nSKILL BODY MARKER\n",
      "utf8",
    );
    backendMode = "server-tool";
    const options = {
      config,
      model,
      requestedModel: "default",
      userId: "alice",
      userHash: "hash",
      sessionStore: sessions,
      handoffStore: handoffs,
      agentIds: ["default"],
      knownUsers: [],
      trace: "no" as const,
      replay: true,
      restorePrefix: true,
    };

    const first = await runResponse({
      ...options,
      body: { input: [{ type: "message", role: "user", content: "read the deploy skill" }] },
    });
    const output = first.output as Record<string, unknown>[];
    expect(output.find((item) => item.type === "server_tool_call")).toMatchObject({
      call_id: "srv_call",
      name: "server_skill_read",
    });
    expect(output.find((item) => item.type === "server_tool_result")).toMatchObject({
      call_id: "srv_call",
      output: expect.stringContaining("SKILL BODY MARKER"),
      is_error: false,
    });

    // A visible-only replay omits server_tool_call/server_tool_result items.
    const second = await runResponse({
      ...options,
      body: {
        input: [
          { type: "message", role: "user", content: "read the deploy skill" },
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "applied" }] },
          { type: "message", role: "user", content: "now apply it" },
        ],
      },
    });
    const sent = captured.at(-1)?.messages as Record<string, unknown>[];
    expect(JSON.stringify(sent)).toContain("server_skill_read");
    expect(JSON.stringify(sent)).toContain("SKILL BODY MARKER");
    expect(sessions.get(String(second.id), "hash")?.conversationId).toBe(String(first.id));
    expect(sessions.get(String(second.id), "hash")?.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
      "assistant",
      "user",
      "assistant",
    ]);
  });
  it("keeps client tool results when splicing a Responses replay prefix", async () => {
    const { config, sessions, handoffs } = await setup();
    const tools = [
      {
        type: "function",
        name: "bash",
        description: "Run a shell command",
        parameters: { type: "object", properties: { command: { type: "string" } } },
      },
    ];
    const options = {
      config,
      model,
      requestedModel: "default",
      userId: "alice",
      userHash: "hash",
      sessionStore: sessions,
      handoffStore: handoffs,
      agentIds: ["default"],
      knownUsers: [],
      trace: "no" as const,
      replay: true,
      restorePrefix: true,
    };
    backendMode = "tool";
    const first = await runResponse({
      ...options,
      body: { input: [{ type: "message", role: "user", content: "run" }], tools },
    });
    const call = (first.output as Record<string, unknown>[]).find((item) => item.type === "function_call");
    expect(call).toMatchObject({ call_id: "call_new", name: "bash" });

    backendMode = "text";
    await runResponse({
      ...options,
      body: {
        input: [
          { type: "message", role: "user", content: "run" },
          call,
          { type: "function_call_output", call_id: "call_new", output: "CLEAN" },
        ],
        tools,
      },
    });
    await runResponse({
      ...options,
      body: {
        input: [
          { type: "message", role: "user", content: "run" },
          call,
          { type: "function_call_output", call_id: "call_new", output: "CLEAN" },
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
          { type: "message", role: "user", content: "again" },
        ],
        tools,
      },
    });
    const sent = captured.at(-1)?.messages as Record<string, unknown>[];
    const conversation = sent.filter((message) => message.role !== "system");
    expect(conversation.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
      "user",
    ]);
    const toolResults = conversation.filter((message) => message.role === "tool");
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0]).toMatchObject({ tool_call_id: "call_new" });
    expect(JSON.stringify(toolResults[0]?.content)).toContain("CLEAN");
    expect(conversation.findIndex((message) => message.role === "tool")).toBe(
      conversation.findIndex((message) => message.role === "assistant") + 1,
    );
  });

  it("does not re-emit client tool calls from the input as new output", async () => {
    const { config, sessions, handoffs } = await setup();
    backendMode = "tool";
    const body = {
      input: [
        { role: "user", content: "review" },
        { type: "function_call", call_id: "call_old", name: "bash", arguments: '{"command":"git status"}' },
        { type: "function_call_output", call_id: "call_old", output: "clean" },
      ],
      tools: [
        {
          type: "function",
          name: "bash",
          description: "Run a shell command",
          parameters: { type: "object", properties: { command: { type: "string" } } },
        },
      ],
    };
    const response = await runResponse({
      config,
      model,
      requestedModel: "default",
      userId: "alice",
      userHash: "hash",
      sessionStore: sessions,
      handoffStore: handoffs,
      agentIds: ["default"],
      knownUsers: [],
            body,
      trace: "no",
    });

    const output = Array.isArray(response.output) ? (response.output as Record<string, unknown>[]) : [];
    const calls = output.filter((item) => item.type === "function_call").map((item) => item.call_id);
    expect(calls).toEqual(["call_new"]);
  });
});

describe("SOUL.md hot swap", () => {
  async function firstTurn(
    run: typeof runResponse,
    config: AssistantConfig,
    sessions: SessionStore,
    handoffs: HandoffStore,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return run({
      config,
      model,
      requestedModel: "default",
      userId: "alice",
      userHash: "hash",
      sessionStore: sessions,
      handoffStore: handoffs,
      agentIds: ["default"],
      knownUsers: [],
            body,
      trace: "no",
    });
  }

  function systemPromptSent(): string {
    const sent = captured.at(-1)?.messages as Record<string, unknown>[];
    return String(sent.find((message) => message.role === "system")?.content ?? "");
  }

  it("keeps the startup SOUL for the process and swaps it in after a restart", async () => {
    const { config, sessions, handoffs } = await setup();
    await writeFile(join(config.agentDir, "SOUL.md"), "You are v1.", "utf8");

    const first = await firstTurn(runResponse, config, sessions, handoffs, {
      input: [{ type: "message", role: "user", content: "hi" }],
    });
    expect(systemPromptSent()).toContain("You are v1.");

    await writeFile(join(config.agentDir, "SOUL.md"), "You are v2.", "utf8");
    await mkdir(join(config.agentDir, "users", "hash", "memories"), { recursive: true });
    await writeFile(join(config.agentDir, "users", "hash", "memories", "MEMORY.md"), "late memory", "utf8");
    const continued = {
      previous_response_id: first.id,
      input: [{ type: "message", role: "user", content: "again" }],
    };

    await firstTurn(runResponse, config, sessions, handoffs, continued);
    expect(systemPromptSent()).toContain("You are v1.");
    expect(systemPromptSent()).not.toContain("You are v2.");

    // A fresh module instance models a process restart: same database, new SOUL snapshot.
    const restartedPath: string = "../src/runner.ts?restart=1";
    const { runResponse: restarted } = (await import(restartedPath)) as { runResponse: typeof runResponse };
    await firstTurn(restarted, config, sessions, handoffs, continued);
    const prompt = systemPromptSent();
    expect(prompt).toContain("You are v2.");
    expect(prompt).not.toContain("You are v1.");
    expect(prompt).toContain("server_session_search");
    expect(prompt).toContain("server_session_recent");
    expect(prompt).not.toContain("late memory");
    expect(sessions.get(String(first.id), "hash")?.systemPrompt).toContain("You are v1.");
  });
});

describe("per-user MCP through runResponse", () => {
  it("exposes mcp_* tools only when allowUserMcp is set and reloads servers between turns", async () => {
    const { config, sessions, handoffs } = await setup();
    const registry = new McpRegistry();
    const fixture = join(import.meta.dir, "fixtures", "mcp-echo.mjs");
    const run = (body: Record<string, unknown>) =>
      runResponse({
        config,
        model,
        requestedModel: "default",
        userId: "alice",
        userHash: "hash",
        sessionStore: sessions,
        handoffStore: handoffs,
        agentIds: ["default"],
        knownUsers: [],
        mcpRegistry: registry,
        body,
        trace: "no",
      });
    const toolNames = () => {
      const sent = captured.at(-1)?.tools as { function?: { name?: string } }[] | undefined;
      return (sent ?? []).map((tool) => tool.function?.name ?? "");
    };
    try {
      await run({ input: [{ type: "message", role: "user", content: "hi" }] });
      expect(toolNames().some((name) => name.startsWith("server_mcp_"))).toBe(false);

      config.allowUserMcp = true;
      await run({ input: [{ type: "message", role: "user", content: "hi" }] });
      expect(toolNames()).toContain("server_mcp_add");

      await mcpConfigTools({ dir: userMcpDir(config.agentDir, "alice"), registry }).add.execute("call_1", {
        name: "fixture",
        type: "stdio",
        command: process.execPath,
        args: [fixture],
      });
      await run({ input: [{ type: "message", role: "user", content: "next" }] });
      expect(toolNames()).toContain("mcp__fixture_echo");
    } finally {
      await registry.close();
    }
  }, 20_000);
});

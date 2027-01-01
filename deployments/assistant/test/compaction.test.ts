import { describe, expect, it } from "bun:test";
import type { Message } from "@mariozechner/pi-ai";
import type { AssistantConfig } from "../src/config.ts";
import { COMPACTION_PREFIX, compactMessages, compactionTokenThreshold, splitUnits } from "../src/compaction.ts";

const user = (text: string, timestamp = 0): Message => ({ role: "user", content: text, timestamp });

const assistant = (text: string, timestamp = 0): Message => ({
  role: "assistant",
  content: [{ type: "text", text }],
  api: "openai-completions",
  provider: "test",
  model: "test",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  stopReason: "stop",
  timestamp,
});

const long = (text: string) => `${text} ${"x".repeat(3_000)}`;

const history: Message[] = [
  user(long("u1")),
  assistant(long("a1")),
  user(long("u2")),
  assistant(long("a2")),
  user(long("u3")),
  assistant(long("a3")),
  user(long("u4")),
  assistant(long("a4")),
];

function config(overrides: Partial<AssistantConfig> = {}): AssistantConfig {
  return {
    port: 0,
    hostname: "127.0.0.1",
    apiUrl: "https://example/v1",
    apiKey: "key",
    modelId: "model",
    modelIds: ["model"],
    contextWindow: 1_000,
    maxTokens: 100,
    vision: false,
    maxInputTokens: 0,
    compactionThreshold: 0.75,
    autoCompact: true,
    compactionKeepTurns: 2,
    compactionModel: "",
    rawLogTurns: 250,
    memoryLimits: { memory: 2_200, user: 1_375 },
    basedir: "/tmp",
    agentsDir: "/tmp/agents",
    agentDir: "/tmp/agent",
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
    infisical: { baseUrl: "x", clientId: "x", clientSecret: "x", projectId: "x", environment: "prod", secretPath: "/" },
    refreshMs: 60_000,
    staticKeys: new Map(),
    ...overrides,
  };
}

describe("splitUnits", () => {
  it("keeps a user turn and its assistant/tool messages together", () => {
    const toolCall: Message = {
      role: "assistant",
      content: [{ type: "toolCall", id: "call_1", name: "read", arguments: {} }],
      api: "openai-completions",
      provider: "test",
      model: "test",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "toolUse",
      timestamp: 0,
    };
    const toolResult: Message = {
      role: "toolResult",
      toolCallId: "call_1",
      toolName: "read",
      content: [{ type: "text", text: "contents" }],
      isError: false,
      timestamp: 0,
    };
    const units = splitUnits([user("u1"), toolCall, toolResult, assistant("done"), user("u2")]);
    expect(units.map((unit) => unit.length)).toEqual([4, 1]);
  });
});

describe("compactMessages", () => {
  it("summarizes older turns, keeps the recent tail, and reports a new entry", async () => {
    const result = await compactMessages({
      systemPrompt: "",
      messages: history,
      tools: [],
      keepTurns: 2,
      thresholdTokens: 1,
      autoCompact: true,
      summarizer: async () => "SUMMARY",
    });
    expect(result.compacted).toBe(true);
    expect(result.droppedMessages).toBe(4);
    expect(result.coveredTurns).toBe(2);
    expect(result.messages).toHaveLength(5);
    expect(result.messages[0]?.role).toBe("user");
    expect(String(result.messages[0]?.content)).toContain(COMPACTION_PREFIX);
    expect(String(result.messages[0]?.content)).toContain("SUMMARY");
    expect(result.messages.slice(1)).toEqual(history.slice(-4));
    expect(result.afterTokens).toBeLessThan(result.beforeTokens);
    expect(result.entry).toMatchObject({ summary: "SUMMARY", coveredTurns: 2, keepTurns: 2, summarizedMessages: 4 });
  });

  it("reuses a stored summary without calling the summarizer", async () => {
    let calls = 0;
    const result = await compactMessages({
      systemPrompt: "",
      messages: history,
      tools: [],
      keepTurns: 2,
      thresholdTokens: 1_000_000,
      autoCompact: true,
      previous: { summary: "OLD", coveredTurns: 2 },
      summarizer: async () => {
        calls++;
        return "NEW";
      },
    });
    expect(calls).toBe(0);
    expect(result.compacted).toBe(true);
    expect(result.entry).toBeUndefined();
    expect(result.messages).toHaveLength(5);
    expect(String(result.messages[0]?.content)).toContain("OLD");
    expect(result.messages.slice(1)).toEqual(history.slice(-4));
  });

  it("folds the previous summary and newer turns into one cumulative entry", async () => {
    let sent = "";
    const result = await compactMessages({
      systemPrompt: "",
      messages: history,
      tools: [],
      keepTurns: 2,
      thresholdTokens: 1,
      autoCompact: true,
      previous: { summary: "PREVIOUS", coveredTurns: 1 },
      summarizer: async (transcript) => {
        sent = transcript;
        return "CUMULATIVE";
      },
    });
    expect(sent).toContain("PREVIOUS");
    expect(sent).toContain("u2");
    expect(result.coveredTurns).toBe(2);
    expect(result.entry).toMatchObject({ summary: "CUMULATIVE", coveredTurns: 2 });
    expect(String(result.messages[0]?.content)).toContain("CUMULATIVE");
  });

  it("keeps the summary ahead of the remaining units after archived turns were pruned", async () => {
    const result = await compactMessages({
      systemPrompt: "",
      messages: history,
      tools: [],
      keepTurns: 2,
      thresholdTokens: 1_000_000,
      autoCompact: true,
      previous: { summary: "ARCHIVED", coveredTurns: 0 },
      summarizer: async () => "NEW",
    });
    expect(result.compacted).toBe(true);
    expect(result.summary).toBe("ARCHIVED");
    expect(String(result.messages[0]?.content)).toContain("ARCHIVED");
    expect(result.messages.slice(1)).toEqual(history);
  });

  it("ignores a stored summary that covers more turns than the client replayed", async () => {
    const result = await compactMessages({
      systemPrompt: "",
      messages: [user("u1"), assistant("a1")],
      tools: [],
      keepTurns: 1,
      thresholdTokens: 1_000_000,
      autoCompact: true,
      previous: { summary: "OLD", coveredTurns: 9 },
      summarizer: async () => "NEW",
    });
    expect(result.compacted).toBe(false);
    expect(result.messages).toEqual([user("u1"), assistant("a1")]);
  });

  it("falls back to a deterministic digest when the summarizer fails", async () => {
    const result = await compactMessages({
      systemPrompt: "",
      messages: history,
      tools: [],
      keepTurns: 1,
      thresholdTokens: 1,
      autoCompact: true,
      summarizer: async () => {
        throw new Error("model down");
      },
    });
    expect(result.compacted).toBe(true);
    expect(result.entry).toBeDefined();
    expect(String(result.messages[0]?.content)).toContain("u1");
  });

  it("leaves the transcript alone when auto-compact is off or under threshold", async () => {
    const off = await compactMessages({
      systemPrompt: "",
      messages: history,
      tools: [],
      keepTurns: 2,
      thresholdTokens: 1,
      autoCompact: false,
      summarizer: async () => "SUMMARY",
    });
    expect(off.compacted).toBe(false);
    expect(off.messages).toBe(history);
    expect(off.entry).toBeUndefined();

    const under = await compactMessages({
      systemPrompt: "",
      messages: history,
      tools: [],
      keepTurns: 2,
      thresholdTokens: 1_000_000,
      autoCompact: true,
      summarizer: async () => "SUMMARY",
    });
    expect(under.compacted).toBe(false);
    expect(under.messages).toBe(history);

    const disabled = await compactMessages({
      systemPrompt: "",
      messages: history,
      tools: [],
      keepTurns: 2,
      thresholdTokens: 0,
      autoCompact: true,
      summarizer: async () => "SUMMARY",
    });
    expect(disabled.compacted).toBe(false);
  });

  it("forces a standalone compaction even for one turn", async () => {
    const result = await compactMessages({
      systemPrompt: "",
      messages: [user("only")],
      tools: [],
      keepTurns: 5,
      thresholdTokens: 1,
      autoCompact: true,
      force: true,
      summarizer: async () => "FORCED",
    });
    expect(result.entry).toMatchObject({ summary: "FORCED", coveredTurns: 1, keepTurns: 0 });
    expect(result.messages).toHaveLength(1);
    expect(String(result.messages[0]?.content)).toContain("FORCED");
  });

  it("does not compact when there are not enough turns", async () => {
    const result = await compactMessages({
      systemPrompt: "",
      messages: [user("u1"), assistant("a1")],
      tools: [],
      keepTurns: 2,
      thresholdTokens: 1,
      autoCompact: true,
      summarizer: async () => "SUMMARY",
    });
    expect(result.compacted).toBe(false);
    expect(result.entry).toBeUndefined();
  });
});

describe("compactionTokenThreshold", () => {
  it("uses the context fraction and respects the hard input limit", () => {
    expect(compactionTokenThreshold(config())).toBe(750);
    expect(compactionTokenThreshold(config({ maxInputTokens: 400 }))).toBe(400);
    expect(compactionTokenThreshold(config({ compactionThreshold: 0 }))).toBe(0);
  });
});

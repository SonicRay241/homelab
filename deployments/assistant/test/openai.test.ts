import { describe, expect, it } from "bun:test";
import { decodeCompactionItem, encodeCompactionItem } from "../src/compaction.ts";
import {
  collectToolNames,
  convertInput,
  extractClientTools,
  messagesToResponseItems,
  outputFunctionCallItem,
  responseShape,
} from "../src/openai.ts";

describe("convertInput", () => {
  it("converts text, instructions, tool calls and their outputs", () => {
    const input = [
      { role: "system", content: [{ type: "input_text", text: "Be terse." }] },
      { role: "user", content: [{ type: "input_text", text: "weather?" }] },
      { type: "function_call", call_id: "call_1", name: "get_weather", arguments: '{"city":"Paris"}' },
      { type: "function_call", call_id: "call_2", name: "get_weather", arguments: '{"city":"Oslo"}' },
      { type: "function_call_output", call_id: "call_1", output: "sunny" },
      { type: "function_call_output", call_id: "call_2", output: "rain" },
    ];

    const converted = convertInput(input);
    expect(converted.instructions).toEqual(["Be terse."]);
    expect(converted.messages).toHaveLength(4);

    const [user, assistant, ...results] = converted.messages;
    expect(user?.role).toBe("user");
    if (assistant?.role !== "assistant") throw new Error("expected assistant");
    expect(assistant.content).toHaveLength(2);
    expect(assistant.content[0]).toMatchObject({ type: "toolCall", id: "call_1", name: "get_weather" });

    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ role: "toolResult", toolCallId: "call_1", toolName: "get_weather" });
    expect(results[1]).toMatchObject({ role: "toolResult", toolCallId: "call_2", toolName: "get_weather" });
  });

  it("resolves tool names from a previous transcript", () => {
    const previous = convertInput("hi").messages;
    const names = collectToolNames([
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call_9", name: "lookup", arguments: {} }],
        api: "openai-completions",
        provider: "test",
        model: "test",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "toolUse",
        timestamp: 0,
      },
      ...previous,
    ]);
    const converted = convertInput([{ type: "function_call_output", call_id: "call_9", output: "ok" }], names);
    expect(converted.messages[0]).toMatchObject({ role: "toolResult", toolName: "lookup" });
  });

  it("merges replayed assistant text and tool calls", () => {
    const converted = convertInput([
      { role: "assistant", content: [{ type: "output_text", text: "checking" }] },
      { type: "function_call", call_id: "c1", name: "lookup", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "done" },
    ]);
    expect(converted.messages).toHaveLength(2);
    const [assistant] = converted.messages;
    if (assistant?.role !== "assistant") throw new Error("expected assistant");
    expect(assistant.content.map((part) => part.type)).toEqual(["text", "toolCall"]);
  });

  it("replays a compaction item and drops items before it", () => {
    const secret = "test-secret";
    const encrypted = encodeCompactionItem(
      { summary: "SUM", coveredTurns: 2, keepTurns: 1, createdAt: 1, beforeTokens: 10, afterTokens: 2 },
      secret,
    );
    const converted = convertInput(
      [
        { role: "user", content: "old" },
        { type: "compaction", encrypted_content: encrypted },
        { role: "user", content: "new" },
      ],
      new Map(),
      (value) => decodeCompactionItem(value, secret),
    );
    expect(converted.compaction?.summary).toBe("SUM");
    expect(converted.messages).toHaveLength(2);
    expect(String(converted.messages[0]?.content)).toContain("SUM");
    expect(converted.messages[1]).toMatchObject({ role: "user", content: "new" });

    const tampered = convertInput(
      [{ type: "compaction", encrypted_content: `${encrypted.slice(0, -2)}xx` }],
      new Map(),
      (value) => decodeCompactionItem(value, secret),
    );
    expect(tampered.messages).toHaveLength(0);
    expect(tampered.compaction).toBeUndefined();
  });

  it("rebuilds server tool calls and results from replayed server items", () => {
    const converted = convertInput([
      { role: "user", content: "read the deploy skill" },
      { type: "server_tool_call", call_id: "srv_1", name: "server_skill_read", arguments: '{"name":"deploy"}' },
      { type: "server_tool_result", call_id: "srv_1", output: "SKILL BODY", is_error: false },
      { type: "server_tool_result", call_id: "orphan_1", output: "ignored", is_error: false },
      { type: "function_call", call_id: "spoof_1", name: "server_bash", arguments: '{"command":"ls"}' },
      { type: "function_call_output", call_id: "orphan_2", output: "ignored" },
      { type: "server_tool_call", call_id: "bad_1", name: "bash", arguments: '{"command":"ls"}' },
      { role: "assistant", content: [{ type: "output_text", text: "done" }] },
    ]);
    expect(converted.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
      "assistant",
    ]);
    const [user, call, result, answer] = converted.messages;
    expect(user?.role).toBe("user");
    if (call?.role !== "assistant") throw new Error("expected assistant");
    expect(call.content).toEqual([
      { type: "toolCall", id: "srv_1", name: "server_skill_read", arguments: { name: "deploy" } },
    ]);
    expect(result).toMatchObject({
      role: "toolResult",
      toolCallId: "srv_1",
      toolName: "server_skill_read",
      isError: false,
      content: [{ type: "text", text: "SKILL BODY" }],
    });
    expect(answer?.role).toBe("assistant");

    const items = messagesToResponseItems(converted.messages);
    expect(items.filter((item) => item.type === "function_call")).toEqual([]);
    expect(items.find((item) => item.type === "server_tool_call")).toMatchObject({
      call_id: "srv_1",
      name: "server_skill_read",
      arguments: '{"name":"deploy"}',
    });
    expect(items.find((item) => item.type === "server_tool_result")).toMatchObject({
      call_id: "srv_1",
      output: "SKILL BODY",
      is_error: false,
    });
  });

  it("skips orphan tool results and server tools sent as function_call items", () => {
    const converted = convertInput([
      { role: "user", content: "hi" },
      { type: "function_call", call_id: "spoof_1", name: "server_bash", arguments: "{}" },
      { type: "function_call_output", call_id: "spoof_1", output: "ignored" },
      { type: "function_call_output", call_id: "orphan_1", output: "ignored" },
    ]);
    expect(converted.messages.map((message) => message.role)).toEqual(["user"]);
  });

  it("converts data-url images and drops remote images", () => {
    const converted = convertInput([
      {
        role: "user",
        content: [
          { type: "input_text", text: "what is this?" },
          { type: "input_image", image_url: "data:image/png;base64,aGVsbG8=" },
          { type: "input_image", image_url: "https://example.com/x.png" },
        ],
      },
    ]);
    const [message] = converted.messages;
    if (message?.role !== "user") throw new Error("expected user");
    expect(Array.isArray(message.content)).toBe(true);
    if (!Array.isArray(message.content)) throw new Error("expected parts");
    expect(message.content.map((part) => part.type)).toEqual(["text", "image"]);
  });
});

describe("extractClientTools", () => {
  it("accepts responses and chat-completions shapes", () => {
    const tools = extractClientTools([
      { type: "function", name: "a", description: "A", parameters: { type: "object", properties: {} } },
      { type: "function", function: { name: "b", description: "B" } },
      { type: "web_search" },
      { type: "function", name: "a" },
    ]);
    expect(tools.map((tool) => tool.name)).toEqual(["a", "b"]);
    expect(tools[1]?.parameters).toEqual({ type: "object", properties: {} });
  });
});

describe("responseShape", () => {
  it("hides usage while in progress and exposes it when completed", () => {
    const inProgress = responseShape({
      id: "resp_1",
      createdAt: 1,
      status: "in_progress",
      model: "m",
      output: [],
      usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 },
      instructions: "",
      tools: [],
      toolChoice: "auto",
      parallelToolCalls: true,
      temperature: 1,
      topP: 1,
      store: true,
      metadata: {},
    });
    expect(inProgress.usage).toBeNull();
    expect(inProgress.reasoning).toEqual({ effort: null, summary: null });

    const completed = responseShape({
      id: "resp_1",
      createdAt: 1,
      status: "completed",
      model: "m",
      output: [],
      usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 },
      instructions: "",
      tools: [],
      toolChoice: "auto",
      parallelToolCalls: true,
      temperature: 1,
      topP: 1,
      store: true,
      metadata: {},
      reasoningEffort: "high",
    });
    expect(completed.reasoning).toEqual({ effort: "high", summary: null });

    const item = outputFunctionCallItem("fc_1", "call_1", "lookup", { q: "x" });
    expect(item.arguments).toBe('{"q":"x"}');
  });
});

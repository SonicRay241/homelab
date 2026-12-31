import { describe, expect, it } from "bun:test";
import { MemoryStore } from "../src/memory.ts";
import { SessionStore } from "../src/sessions.ts";
import {
  isServerToolName,
  memoryTool,
  namespaceServerTool,
  SERVER_TOOL_HEADER,
  SERVER_TOOL_INSTRUCTIONS,
  SERVER_TOOL_PREFIX,
  sessionRecentTool,
} from "../src/tools.ts";

describe("server tool namespacing", () => {
  it("prefixes server tools without mutating the original", () => {
    const original = memoryTool(new MemoryStore("/tmp/assistant-tool-test"));
    const namespaced = namespaceServerTool(original);

    expect(SERVER_TOOL_PREFIX).toBe("server_");
    expect(original.name).toBe("memory");
    expect(namespaced.name).toBe("server_memory");
    expect(namespaced.execute).toBe(original.execute);
    expect(namespaced.parameters).toBe(original.parameters);
  });

  it("advertises the store's configured memory limits", () => {
    const store = new MemoryStore("/tmp/assistant-tool-test", { memory: 500, user: 90 });
    expect(memoryTool(store).description).toContain("memory 500 chars, user 90 chars");
    expect(memoryTool(new MemoryStore("/tmp/assistant-tool-test")).description).toContain(
      "memory 2200 chars, user 1375 chars",
    );
  });

  it("reserves the prefix for server tools while leaving client names alone", () => {
    expect(isServerToolName("server_memory")).toBe(true);
    expect(isServerToolName("server_bash")).toBe(true);
    expect(isServerToolName("mcp__example_echo")).toBe(true);
    expect(isServerToolName("memory")).toBe(false);
    expect(isServerToolName("bash")).toBe(false);
    expect(isServerToolName("my_server_tool")).toBe(false);
  });

  it("explains the convention in the system prompt block", () => {
    expect(SERVER_TOOL_INSTRUCTIONS.startsWith(SERVER_TOOL_HEADER)).toBe(true);
    expect(SERVER_TOOL_INSTRUCTIONS).toContain("`server_`");
    expect(SERVER_TOOL_INSTRUCTIONS).toContain("`mcp__<server>_<tool>`");
    expect(SERVER_TOOL_INSTRUCTIONS).toContain("belongs to the harness");
    expect(SERVER_TOOL_INSTRUCTIONS).toContain("`server_session_recent`");
    // Default to the harness's tools; server tools only when the task needs them.
    expect(SERVER_TOOL_INSTRUCTIONS).toContain("Prefer the harness's tools by default");
  });

  it("advertises the recent-conversations tool under the server prefix", () => {
    const tool = namespaceServerTool(sessionRecentTool(new SessionStore(":memory:"), "hash"));
    expect(tool.name).toBe("server_session_recent");
    expect(tool.description).toContain("conversation_id");
  });
});

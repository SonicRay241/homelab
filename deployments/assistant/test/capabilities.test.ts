import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadToolScope } from "../src/agent-config.ts";
import { discoverAgents } from "../src/agents.ts";
import {
  DEFAULT_TOOL_SCOPE,
  mcpToolDenied,
  toolAllowed,
  toolScopeInstructions,
  unmatchedAllowEntries,
  type ToolScope,
} from "../src/capabilities.ts";
import type { AssistantConfig } from "../src/config.ts";
import { createWorkspaceTools } from "../src/workspace.ts";

const dirs: string[] = [];

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const scope = (overrides: Partial<ToolScope> = {}): ToolScope => ({ ...DEFAULT_TOOL_SCOPE, ...overrides });

describe("tool scope", () => {
  it("matches server_ names bare, by prefix wildcard, and lets deny win", () => {
    const allow = scope({ allow: ["memory", "skill_*"], deny: ["skill_delete"] });
    expect(toolAllowed(allow, "server_memory")).toBe(true);
    expect(toolAllowed(allow, "server_skill_read")).toBe(true);
    expect(toolAllowed(allow, "server_skill_delete")).toBe(false);
    expect(toolAllowed(allow, "server_bash")).toBe(false);
    // Empty allow = everything not denied.
    expect(toolAllowed(scope({ deny: ["bash"] }), "server_bash")).toBe(false);
    expect(toolAllowed(scope({ deny: ["bash"] }), "server_memory")).toBe(true);
  });

  it("hides MCP servers by name", () => {
    const denied = scope({ mcpDeny: ["dokploy"] });
    expect(mcpToolDenied(denied, "mcp__dokploy_application_one")).toBe(true);
    expect(mcpToolDenied(denied, "mcp__other_thing")).toBe(false);
    expect(mcpToolDenied(denied, "server_memory")).toBe(false);
  });

  it("allows every tool of an MCP server named by its short form", () => {
    const allow = scope({ allow: ["dokploy", "memory"] });
    expect(toolAllowed(allow, "mcp__dokploy_application_one")).toBe(true);
    // A server whose name has an underscore still matches as a whole.
    expect(toolAllowed(scope({ allow: ["my_server"] }), "mcp__my_server_some_tool")).toBe(true);
    expect(toolAllowed(allow, "mcp__other_thing")).toBe(false);
    // The full wire name and a prefix wildcard keep working too.
    expect(toolAllowed(scope({ allow: ["mcp__dokploy_application_one"] }), "mcp__dokploy_application_one")).toBe(true);
    expect(toolAllowed(scope({ allow: ["dokploy_*"] }), "mcp__dokploy_application_one")).toBe(true);
    // A short form that names no offered tool is still reported as unmatched.
    expect(unmatchedAllowEntries(scope({ allow: ["dokpoy"] }), ["mcp__dokploy_application_one"])).toEqual(["dokpoy"]);
  });

  it("reports allow entries that match no offered tool", () => {
    const offered = ["server_memory", "server_skill_read"];
    expect(unmatchedAllowEntries(scope({ allow: ["memory", "skil_*"] }), offered)).toEqual(["skil_*"]);
  });
});

describe("shell tier", () => {
  it("drops server_bash when the tier is off", () => {
    const workspace = join(tmpdir(), "assistant-shell-off");
    expect(createWorkspaceTools(workspace, "off").map((tool) => tool.name)).toEqual(["read", "write", "edit"]);
    expect(createWorkspaceTools(workspace, "high").map((tool) => tool.name)).toContain("bash");
  });

  it("defaults to low and keeps host tooling off the low PATH", async () => {
    expect(DEFAULT_TOOL_SCOPE.shell).toBe("low");
    // shell: low keeps the shell, so it is not a restricted toolset.
    expect(toolScopeInstructions(["server_bash"], DEFAULT_TOOL_SCOPE)).toBeNull();

    const workspace = await tempDir("assistant-shell-low-");
    const bash = createWorkspaceTools(workspace).find((tool) => tool.name === "bash");
    if (!bash) throw new Error("expected bash in the default toolset");
    const run = async (command: string) =>
      JSON.parse(
        (
          await bash.execute("1", { command })
        ).content.flatMap((part) => (part.type === "text" && part.text ? [part.text] : [])).join(""),
      ) as { exit_code: number; stdout: string };
    const python = await run("command -v python3");
    expect(python.exit_code).toBe(0);
    expect((await run("command -v ssh")).exit_code).not.toBe(0);
    expect((await run("command -v tailscale")).exit_code).not.toBe(0);
  });
});

describe("loadToolScope", () => {
  it("reads the tools block, and keeps the previous scope on a broken file", async () => {
    const dir = await tempDir("assistant-scope-");
    await writeFile(
      join(dir, "config.yaml"),
      "shell: low\ntools:\n  allow: [memory]\n  deny: [bash]\n  mcpDeny: [dokploy]\n",
      "utf8",
    );
    const loaded = loadToolScope(dir, DEFAULT_TOOL_SCOPE);
    expect(loaded).toEqual({ shell: "low", allow: ["memory"], deny: ["bash"], mcpDeny: ["dokploy"] });

    await writeFile(join(dir, "config.yaml"), "shell: nonsense\n", "utf8");
    expect(loadToolScope(dir, loaded)).toEqual(loaded);
  });
});

describe("AGENTS allowlist", () => {
  it("boots only listed agents and falls back to the default when nothing matches", async () => {
    const root = await tempDir("assistant-agents-");
    const defaultDir = await tempDir("assistant-default-");
    await writeFile(join(defaultDir, "SOUL.md"), "default", "utf8");
    for (const name of ["alpha", "beta"]) {
      await mkdir(join(root, name), { recursive: true });
      await writeFile(join(root, name, "SOUL.md"), name, "utf8");
    }
    const base = {
      port: 8787,
      hostname: "0.0.0.0",
      apiUrl: "https://env.example/v1",
      apiKey: "env-key",
      modelId: "env-model",
      modelIds: ["env-model"],
      contextWindow: 128_000,
      maxTokens: 8_192,
      vision: false,
      maxInputTokens: 0,
      compactionThreshold: 0.75,
      autoCompact: true,
      compactionKeepTurns: 6,
      compactionModel: "",
      rawLogTurns: 250,
      memoryLimits: { memory: 2_200, user: 1_375 },
      basedir: root,
      agentsDir: root,
      agentsAllowlist: ["alpha"],
      agentDir: defaultDir,
      agentId: "default",
      allowedUsers: [],
      deniedUsers: [],
      allowUserMcp: false,
      allowAgentMcp: false,
      agentMcpAllowedUsers: [],
      userMcpAllowedUsers: [],
      toolScope: DEFAULT_TOOL_SCOPE,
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
    } as AssistantConfig;

    expect(discoverAgents(base).map((agent) => agent.id)).toEqual(["alpha"]);
    expect(discoverAgents({ ...base, agentsAllowlist: ["nope"] }).map((agent) => agent.id)).toEqual(["default"]);
  });
});

describe("runResponse tool gating", () => {
  it("filters the offered tools and advertises them in the prompt", async () => {
    const { runResponse } = await import("../src/runner.ts");
    const { SessionStore } = await import("../src/sessions.ts");
    const { HandoffStore } = await import("../src/handoffs.ts");
    const { buildModel } = await import("../src/model.ts");

    const seen: Record<string, unknown>[] = [];
    const backend = Bun.serve({
      port: 0,
      async fetch(req) {
        seen.push((await req.json()) as Record<string, unknown>);
        const chunk = (v: unknown) => `data: ${JSON.stringify(v)}\n\n`;
        const body = [
          chunk({
            id: "c",
            object: "chat.completion.chunk",
            created: 0,
            model: "fake",
            choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
          "data: [DONE]\n\n",
        ];
        return new Response(body.join(""), { headers: { "content-type": "text/event-stream" } });
      },
    });

    const root = await tempDir("assistant-gate-");
    const agentDir = join(root, "agent");
    await mkdir(agentDir, { recursive: true });
    await writeFile(join(agentDir, "SOUL.md"), "You are gated.", "utf8");
    await writeFile(join(agentDir, "config.yaml"), "shell: off\ntools:\n  allow: [memory]\n", "utf8");

    const config: AssistantConfig = {
      port: 0,
      hostname: "127.0.0.1",
      apiUrl: `http://127.0.0.1:${backend.port}/v1`,
      apiKey: "test",
      modelId: "fake",
      modelIds: ["fake"],
      contextWindow: 128_000,
      maxTokens: 8_192,
      vision: false,
      maxInputTokens: 0,
      compactionThreshold: 1,
      autoCompact: false,
      compactionKeepTurns: 2,
      compactionModel: "",
      rawLogTurns: 0,
      memoryLimits: { memory: 2_200, user: 1_375 },
      basedir: root,
      agentsDir: root,
      agentsAllowlist: [],
      agentDir,
      agentId: "default",
      allowedUsers: [],
      deniedUsers: [],
      allowUserMcp: false,
      allowAgentMcp: false,
      agentMcpAllowedUsers: [],
      userMcpAllowedUsers: [],
      toolScope: DEFAULT_TOOL_SCOPE,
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
    const sessions = new SessionStore(join(agentDir, "sessions.db"));
    const handoffs = new HandoffStore(join(agentDir, "handoffs.db"));
    try {
      await runResponse({
        config,
        model: buildModel(config),
        requestedModel: "default",
        userId: "alice",
        userHash: "hash",
        sessionStore: sessions,
        handoffStore: handoffs,
        agentIds: ["default"],
        knownUsers: [],
        body: { input: [{ type: "message", role: "user", content: "hi" }] },
        trace: "no",
      });
    } finally {
      sessions.close();
      handoffs.close();
      backend.stop(true);
    }

    const sent = seen.at(-1) as {
      tools?: { function?: { name?: string } }[];
      messages?: { role: string; content: string }[];
    };
    const names = (sent.tools ?? []).map((tool) => tool.function?.name ?? "");
    expect(names).toEqual(["server_memory"]);
    const prompt = sent.messages?.find((message) => message.role === "system")?.content ?? "";
    expect(prompt).toContain("# Tools available in this conversation");
    expect(prompt).toContain("server_memory");
  });
});

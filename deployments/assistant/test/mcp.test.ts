import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createMcpToolName,
  mcpConfigFile,
  mcpConfigTools,
  McpRegistry,
  parseMcpConfig,
  userMcpConfigFile,
  userMcpDir,
} from "../src/mcp.ts";
import { isAgentMcpAllowed, isUserMcpAllowed, type AssistantConfig } from "../src/config.ts";
import { McpOAuthProvider, oauthStateFile } from "../src/mcp-oauth.ts";

const dirs: string[] = [];
const fixture = join(import.meta.dir, "fixtures", "mcp-echo.mjs");

function writeUserConfig(dir: string, user: string, config: unknown): void {
  mkdirSync(userMcpDir(dir, user), { recursive: true });
  writeFileSync(userMcpConfigFile(dir, user), JSON.stringify(config));
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "assistant-mcp-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("MCP config", () => {
  it("finds mcp.json before .mcp.json", () => {
    const dir = tempDir();
    writeFileSync(join(dir, ".mcp.json"), "{}");
    expect(mcpConfigFile(dir)).toBe(join(dir, ".mcp.json"));
    writeFileSync(join(dir, "mcp.json"), "{}");
    expect(mcpConfigFile(dir)).toBe(join(dir, "mcp.json"));
  });

  it("parses stdio and HTTP configs", () => {
    const dir = tempDir();
    const config = parseMcpConfig(
      {
        mcpServers: {
          local: {
            type: "stdio",
            command: "npx",
            args: ["-y", "example"],
            env: { TOKEN: "x" },
            cwd: "project",
          },
          remote: {
            type: "http",
            url: "https://example.test/mcp",
            headers: { Authorization: "Bearer x" },
            timeout: 5000,
          },
        },
        disabledServers: ["remote"],
      },
      join(dir, "mcp.json"),
      dir,
    );

    expect(config.servers.map((server) => server.name)).toEqual(["local", "remote"]);
    expect(config.servers[0]?.cwd).toBe(join(dir, "project"));
    expect(config.servers[1]?.headers).toEqual({ Authorization: "Bearer x" });
    expect(config.servers[1]?.timeout).toBe(5000);
    expect(config.disabled.has("remote")).toBe(true);
  });

  it("rejects invalid configs", () => {
    const dir = tempDir();
    expect(() => parseMcpConfig({ mcpServers: { bad: { type: "stdio" } } }, "mcp.json", dir)).toThrow(
      "command",
    );
    expect(() => parseMcpConfig({ mcpServers: { "bad name": { command: "x" } } }, "mcp.json", dir)).toThrow(
      "invalid MCP server name",
    );
  });

  it("mints stable, short, collision-prone names", () => {
    expect(createMcpToolName("example-local", "echo")).toBe("mcp__example_local_echo");
    expect(createMcpToolName("puppeteer", "puppeteer_screenshot")).toBe("mcp__puppeteer_screenshot");
    expect(createMcpToolName("server", "UPPER case!").length).toBeLessThanOrEqual(64);
    expect(createMcpToolName("a".repeat(100), "b".repeat(100)).length).toBeLessThanOrEqual(64);
  });
});

describe("MCP stdio bridge", () => {
  it("honors disabledServers and enabledServers", async () => {
    const dir = tempDir();
    const server = {
      type: "stdio",
      command: process.execPath,
      args: [fixture],
    };
    const registry = new McpRegistry();
    try {
      writeFileSync(join(dir, "mcp.json"), JSON.stringify({ mcpServers: { fixture: server }, disabledServers: ["fixture"] }));
      expect(await registry.toolsFor(dir)).toHaveLength(0);
      expect(registry.isConnected(dir, "fixture")).toBe(false);

      writeFileSync(
        join(dir, "mcp.json"),
        JSON.stringify({
          mcpServers: { fixture: { ...server, enabled: false } },
          enabledServers: ["fixture"],
        }),
      );
      expect((await registry.toolsFor(dir)).map((tool) => tool.name)).toEqual(["mcp__fixture_echo"]);
      expect(registry.isConnected(dir, "fixture")).toBe(true);
    } finally {
      await registry.close();
    }
  }, 20_000);

  it("connects, lists tools, and calls one", async () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          fixture: {
            type: "stdio",
            command: process.execPath,
            args: [fixture],
          },
        },
      }),
    );

    const registry = new McpRegistry();
    try {
      const tools = await registry.toolsFor(dir);
      expect(tools.map((tool) => tool.name)).toEqual(["mcp__fixture_echo"]);
      expect(tools[0]?.description).toContain('tool "echo"');

      const result = await tools[0]!.execute("call_1", { text: "hi" });
      expect(result.content).toEqual([{ type: "text", text: "echo:hi" }]);
      expect(result.details).toEqual({
        mcp: { server: "fixture", tool: "echo", structuredContent: undefined },
      });
    } finally {
      await registry.close();
    }
  }, 20_000);

  it("picks up an edited mcp.json without a restart", async () => {
    const dir = tempDir();
    const registry = new McpRegistry();
    try {
      writeFileSync(join(dir, "mcp.json"), JSON.stringify({ mcpServers: {} }));
      expect(await registry.toolsFor(dir)).toEqual([]);

      writeFileSync(
        join(dir, "mcp.json"),
        JSON.stringify({
          mcpServers: { fixture: { type: "stdio", command: process.execPath, args: [fixture] } },
        }),
      );
      expect((await registry.toolsFor(dir)).map((tool) => tool.name)).toEqual(["mcp__fixture_echo"]);

      writeFileSync(join(dir, "mcp.json"), JSON.stringify({ mcpServers: {} }));
      expect(await registry.toolsFor(dir)).toEqual([]);
      expect(registry.isConnected(dir, "fixture")).toBe(false);
    } finally {
      await registry.close();
    }
  }, 20_000);

  it("expands ${secret:NAME} from the agent secrets file", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "secrets.json"), JSON.stringify({ API_TOKEN: "s3cret" }));
    const config = parseMcpConfig(
      { mcpServers: { remote: { type: "http", url: "https://x.test/mcp", headers: { Authorization: "Bearer ${secret:API_TOKEN}" } } } },
      join(dir, "mcp.json"),
      dir,
    );
    expect(config.servers[0]?.headers).toEqual({ Authorization: "Bearer s3cret" });
  });
});

describe("per-user MCP", () => {
  const fixtureServer = (extra: Record<string, unknown> = {}) => ({
    type: "stdio",
    command: process.execPath,
    args: [fixture],
    ...extra,
  });

  it("gates per-user MCP behind allowUserMcp and the allowlist", () => {
    const config = (allowUserMcp: boolean, users: string[]) =>
      ({
        allowUserMcp,
        userMcpAllowedUsers: users,
        allowedUsers: [],
        deniedUsers: [],
      }) as Pick<AssistantConfig, "allowUserMcp" | "userMcpAllowedUsers" | "allowedUsers" | "deniedUsers">;
    expect(isUserMcpAllowed(config(false, []), "alice")).toBe(false);
    expect(isUserMcpAllowed(config(true, []), "alice")).toBe(true);
    expect(isUserMcpAllowed(config(true, ["alice"]), "alice")).toBe(true);
    expect(isUserMcpAllowed(config(true, ["alice"]), "bob")).toBe(false);
  });

  it("gates agent-wide MCP management with its own flag and allowlist", () => {
    const config = (allowAgentMcp: boolean, users: string[]) =>
      ({ allowAgentMcp, agentMcpAllowedUsers: users, allowedUsers: [], deniedUsers: [] }) as Pick<
        AssistantConfig,
        "allowAgentMcp" | "agentMcpAllowedUsers" | "allowedUsers" | "deniedUsers"
      >;
    expect(isAgentMcpAllowed(config(false, []), "alice")).toBe(false);
    expect(isAgentMcpAllowed(config(true, []), "alice")).toBe(true);
    expect(isAgentMcpAllowed(config(true, ["alice"]), "bob")).toBe(false);
  });

  it("reloads a user's servers when the config file changes", async () => {
    const dir = tempDir();
    const registry = new McpRegistry();
    try {
      const alice = userMcpDir(dir, "alice");
      expect(await registry.toolsFor(alice)).toEqual([]);
      writeUserConfig(dir, "alice", { mcpServers: { fixture: fixtureServer() } });
      expect((await registry.toolsFor(alice)).map((tool) => tool.name)).toEqual(["mcp__fixture_echo"]);
      writeUserConfig(dir, "alice", { mcpServers: {} });
      expect(await registry.toolsFor(alice)).toEqual([]);
    } finally {
      await registry.close();
    }
  }, 20_000);

  it("manages a user's servers through the mcp_* tools", async () => {
    const dir = tempDir();
    const registry = new McpRegistry();
    const { add, list, remove } = mcpConfigTools({ dir: userMcpDir(dir, "alice"), registry });
    try {
      await add.execute("call_1", { name: "fixture", type: "stdio", command: process.execPath, args: [fixture] });
      const listed = await list.execute("call_2", {});
      const text = listed.content[0];
      expect(text?.type === "text" ? text.text : "").toContain('"name":"fixture"');
      await remove.execute("call_3", { name: "fixture" });
      const empty = await list.execute("call_4", {});
      expect(empty.content[0]?.type === "text" ? empty.content[0].text : "").toContain('"servers":[]');
      await expect(add.execute("call_5", { name: "bad name" })).rejects.toThrow("invalid MCP server name");
      expect(userMcpDir(dir, "alice")).toBe(join(dir, "users", "alice", "mcp"));
    } finally {
      await registry.close();
      rmSync(join(dir, "users"), { recursive: true, force: true });
    }
  });

  it("does not leak one user's servers to another", async () => {
    const dir = tempDir();
    writeUserConfig(dir, "alice", { mcpServers: { fixture: fixtureServer() } });
    const registry = new McpRegistry();
    try {
      expect((await registry.toolsFor(userMcpDir(dir, "alice"))).map((tool) => tool.name)).toEqual(["mcp__fixture_echo"]);
      expect(await registry.toolsFor(userMcpDir(dir, "bob"))).toEqual([]);
    } finally {
      await registry.close();
    }
  }, 20_000);
});

describe("MCP OAuth state", () => {
  it("persists registration, tokens and a pending login URL privately", () => {
    const dir = tempDir();
    const file = oauthStateFile(dir, "dokploy");
    const provider = new McpOAuthProvider(file);
    provider.saveClientInformation({ client_id: "abc", issuer: "https://auth.test" });
    provider.saveTokens({ access_token: "a", token_type: "Bearer", expires_in: 3600, refresh_token: "r" });
    provider.redirectToAuthorization(new URL("https://auth.test/authorize?x=1"));

    const reopened = new McpOAuthProvider(file);
    expect(reopened.clientInformation()?.client_id).toBe("abc");
    expect(reopened.hasRefreshToken).toBe(true);
    expect(reopened.pendingAuthorizationUrl).toBe("https://auth.test/authorize?x=1");
    expect(reopened.expiresAt ?? 0).toBeGreaterThan(Date.now());
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});

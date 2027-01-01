import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type, type ImageContent, type TextContent } from "@mariozechner/pi-ai";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Tool as McpTool } from "@modelcontextprotocol/sdk/types.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { auth, UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { isRecord } from "./guards.ts";
import { McpOAuth, McpOAuthProvider, oauthStateFile } from "./mcp-oauth.ts";
import { expandConfigValue } from "./secrets.ts";
import { MCP_TOOL_PREFIX } from "./tools.ts";

export const MCP_CONFIG_FILES = ["mcp.json", ".mcp.json"] as const;

const SERVER_NAME = /^[A-Za-z0-9_.-]{1,100}$/;
const DEFAULT_TIMEOUT = 30_000;
/** Effectively disabled; the SDK has no "no timeout" sentinel. */
const NO_TIMEOUT = 2_147_483_647;
const MAX_TOOL_NAME = 64;

export type McpTransportType = "stdio" | "http" | "sse";

export interface McpServerConfig {
  name: string;
  type: McpTransportType;
  enabled: boolean;
  timeout: number;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
}

export interface McpConfig {
  servers: McpServerConfig[];
  disabled: Set<string>;
  enabled: Set<string>;
}

export function mcpConfigFile(agentDir: string): string | undefined {
  for (const name of MCP_CONFIG_FILES) {
    const file = join(agentDir, name);
    if (existsSync(file)) return file;
  }
  return undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stringValue(value: unknown, key: string, file: string, agentDir: string): string {
  if (typeof value !== "string" || !value) throw new Error(`${file}: ${key} must be a non-empty string`);
  return expandConfigValue(value, agentDir);
}

function stringArray(value: unknown, key: string, file: string, agentDir: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new Error(`${file}: ${key} must be an array of strings`);
  }
  return value.map((entry) => expandConfigValue(entry, agentDir));
}

function stringMap(value: unknown, key: string, file: string, agentDir: string): Record<string, string> {
  if (!isRecord(value)) throw new Error(`${file}: ${key} must be an object of strings`);
  const map: Record<string, string> = {};
  for (const [name, entry] of Object.entries(value)) {
    if (typeof entry !== "string") throw new Error(`${file}: ${key}.${name} must be a string`);
    map[name] = expandConfigValue(entry, agentDir);
  }
  return map;
}

function stringSet(value: unknown, key: string, file: string): Set<string> {
  if (value === undefined) return new Set();
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new Error(`${file}: ${key} must be an array of strings`);
  }
  return new Set(value);
}

function serverConfig(name: string, raw: unknown, file: string, agentDir: string): McpServerConfig {
  if (!isRecord(raw)) throw new Error(`${file}: mcpServers.${name} must be an object`);

  const type = raw.type ?? (typeof raw.command === "string" ? "stdio" : typeof raw.url === "string" ? "http" : "stdio");
  if (type !== "stdio" && type !== "http" && type !== "sse") {
    throw new Error(`${file}: mcpServers.${name}.type must be stdio, http, or sse`);
  }

  const enabled = raw.enabled === undefined ? true : raw.enabled;
  if (typeof enabled !== "boolean") throw new Error(`${file}: mcpServers.${name}.enabled must be a boolean`);

  const timeout = raw.timeout === undefined ? DEFAULT_TIMEOUT : raw.timeout;
  if (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout < 0) {
    throw new Error(`${file}: mcpServers.${name}.timeout must be a non-negative number`);
  }

  if (type === "stdio") {
    const command = stringValue(raw.command, `mcpServers.${name}.command`, file, agentDir);
    const args = raw.args === undefined ? [] : stringArray(raw.args, `mcpServers.${name}.args`, file, agentDir);
    const env = raw.env === undefined ? undefined : stringMap(raw.env, `mcpServers.${name}.env`, file, agentDir);
    let cwd: string | undefined;
    if (raw.cwd !== undefined) {
      const expanded = stringValue(raw.cwd, `mcpServers.${name}.cwd`, file, agentDir);
      cwd = isAbsolute(expanded) ? expanded : resolve(agentDir, expanded);
    }
    return { name, type, enabled, timeout, command, args, env, cwd };
  }

  const url = stringValue(raw.url, `mcpServers.${name}.url`, file, agentDir);
  const headers =
    raw.headers === undefined ? undefined : stringMap(raw.headers, `mcpServers.${name}.headers`, file, agentDir);
  return { name, type, enabled, timeout, url, headers };
}

/** Parses the standard mcp.json shape (with the OMP discovery-only root lists). */
export function parseMcpConfig(value: unknown, file: string, agentDir: string): McpConfig {
  if (!isRecord(value)) throw new Error(`${file}: expected a JSON object`);
  const servers: McpServerConfig[] = [];
  if (value.mcpServers !== undefined) {
    if (!isRecord(value.mcpServers)) throw new Error(`${file}: mcpServers must be an object`);
    for (const [name, raw] of Object.entries(value.mcpServers)) {
      if (!SERVER_NAME.test(name)) {
        throw new Error(`${file}: invalid MCP server name ${JSON.stringify(name)} (use [A-Za-z0-9_.-], max 100)`);
      }
      servers.push(serverConfig(name, raw, file, agentDir));
    }
  }
  return {
    servers,
    disabled: stringSet(value.disabledServers, "disabledServers", file),
    enabled: stringSet(value.enabledServers, "enabledServers", file),
  };
}

function isEnabled(config: McpConfig, server: McpServerConfig): boolean {
  if (config.disabled.has(server.name)) return false;
  return server.enabled || config.enabled.has(server.name);
}

function requestTimeout(server: McpServerConfig): number {
  return server.timeout > 0 ? server.timeout : NO_TIMEOUT;
}

function transportFor(server: McpServerConfig, oauth: McpOAuth): Transport {
  if (server.type === "stdio") {
    return new StdioClientTransport({
      command: server.command ?? "",
      args: server.args,
      env: server.env,
      cwd: server.cwd,
      stderr: "inherit",
    });
  }

  if (!server.url) throw new Error(`MCP server ${server.name} has no URL`);
  const url = new URL(server.url);
  const headers = server.headers;
  if (server.type === "http") {
    return new StreamableHTTPClientTransport(url, {
      ...(headers ? { requestInit: { headers } } : {}),
      authProvider: oauth.provider,
      fetch: oauth.fetch,
    });
  }

  return new SSEClientTransport(url, {
    authProvider: oauth.provider,
    fetch: oauth.fetch,
    requestInit: headers ? { headers } : undefined,
    eventSourceInit: headers
      ? {
          fetch: async (input, init) => {
            const merged = new Headers(init.headers);
            for (const [key, value] of Object.entries(headers)) {
              if (!merged.has(key)) merged.set(key, value);
            }
            return fetch(input, { ...init, headers: merged });
          },
        }
      : undefined,
  });
}

async function connect(server: McpServerConfig, oauth: McpOAuth): Promise<Client> {
  const transport = transportFor(server, oauth);
  const client = new Client({ name: "pi-assistant", version: "1.0.0" }, { capabilities: {} });
  try {
    await client.connect(transport, { timeout: requestTimeout(server) });
    return client;
  } catch (error) {
    await transport.close().catch(() => {});
    throw error;
  }
}

async function listTools(client: Client, timeout: number): Promise<McpTool[]> {
  const tools: McpTool[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined, { timeout: timeout > 0 ? timeout : NO_TIMEOUT });
    tools.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor);
  return tools;
}

export function sanitizePart(value: string, fallback: string): string {
  const sanitized = value
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  return sanitized || fallback;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 8);
}

function capToolName(name: string): string {
  if (name.length <= MAX_TOOL_NAME) return name;
  const suffix = `_${hash(name)}`;
  return `${name.slice(0, MAX_TOOL_NAME - suffix.length)}${suffix}`;
}

/** OMP-compatible public name: mcp__<server>_<tool>, max 64 chars. */
export function createMcpToolName(serverName: string, toolName: string): string {
  const server = sanitizePart(serverName, "server");
  let tool = sanitizePart(toolName, "tool");
  if (tool.startsWith(`${server}_`)) tool = tool.slice(server.length + 1);
  return capToolName(`${MCP_TOOL_PREFIX}${server}_${tool}`);
}

function mcpToolName(serverName: string, toolName: string, used: Set<string>): string {
  const base = createMcpToolName(serverName, toolName);
  let name = base;
  for (let attempt = 0; used.has(name); attempt++) {
    name = capToolName(`${base}_${hash(`${serverName}\0${toolName}\0${attempt}`)}`);
  }
  used.add(name);
  return name;
}

function textContent(text: string): TextContent {
  return { type: "text", text };
}

function asText(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

interface MappedResult {
  content: (TextContent | ImageContent)[];
  text: string;
  structured: unknown;
  isError: boolean;
}

function mapResult(result: unknown): MappedResult {
  const record = isRecord(result) ? result : {};

  if ("toolResult" in record) {
    const text = asText(record.toolResult);
    return { content: [textContent(text)], text, structured: undefined, isError: false };
  }

  const content: (TextContent | ImageContent)[] = [];
  let pending = "";
  let text = "";
  const append = (value: string) => {
    pending += pending ? `\n${value}` : value;
    text += text ? `\n${value}` : value;
  };
  const flush = () => {
    if (pending) {
      content.push(textContent(pending));
      pending = "";
    }
  };

  for (const item of Array.isArray(record.content) ? record.content : []) {
    if (!isRecord(item)) continue;
    switch (item.type) {
      case "text":
        if (typeof item.text === "string") append(item.text);
        break;
      case "image":
        if (typeof item.data === "string" && typeof item.mimeType === "string") {
          flush();
          content.push({ type: "image", data: item.data, mimeType: item.mimeType });
        }
        break;
      case "resource": {
        const resource = isRecord(item.resource) ? item.resource : {};
        const uri = typeof resource.uri === "string" ? resource.uri : "unknown";
        if (typeof resource.text === "string") append(`[Resource: ${uri}]\n${resource.text}`);
        else append(`[Resource: ${uri}${typeof resource.blob === "string" ? " (blob)" : ""}]`);
        break;
      }
      case "resource_link": {
        const uri = typeof item.uri === "string" ? item.uri : "unknown";
        const name = typeof item.name === "string" ? item.name : "resource";
        append(`[Resource link: ${name} (${uri})]`);
        break;
      }
      case "audio":
        append(`[Audio${typeof item.mimeType === "string" ? `: ${item.mimeType}` : ""}]`);
        break;
      default:
        break;
    }
  }
  flush();

  if (content.length === 0 && record.structuredContent !== undefined) {
    const structured = asText(record.structuredContent);
    content.push(textContent(structured));
    text = structured;
  }
  if (content.length === 0) content.push(textContent(""));

  return {
    content,
    text,
    structured: record.structuredContent,
    isError: record.isError === true,
  };
}

function createTool(registry: McpRegistry, entry: ServerEntry, tool: McpTool, name: string): AgentTool {
  const server = entry.config;
  const schema = isRecord(tool.inputSchema) && tool.inputSchema.type === "object"
    ? tool.inputSchema
    : { type: "object", properties: {}, additionalProperties: false };
  const own = tool.description?.trim() || `MCP tool ${tool.name} from ${server.name}`;
  // The public name is reshaped; keep the server's own names visible to the model.
  const description = `${own}\n\nMCP server "${server.name}", tool "${tool.name}".`;
  const label = tool.annotations?.title?.trim() || tool.name;

  return {
    name,
    label: `${server.name}: ${label}`,
    description,
    parameters: Type.Unsafe(schema),
    execute: async (_toolCallId, params, signal) => {
      const args = isRecord(params) ? params : {};
      try {
        const result = await registry.callTool(entry, tool.name, args, signal);
        const mapped = mapResult(result);
        if (mapped.isError) {
          throw new Error(mapped.text || `MCP tool ${server.name}/${tool.name} returned an error`);
        }
        return {
          content: mapped.content,
          details: {
            mcp: { server: server.name, tool: tool.name, structuredContent: mapped.structured },
          },
        };
      } catch (error) {
        throw new Error(`MCP tool ${server.name}/${tool.name} failed: ${errorMessage(error)}`);
      }
    },
  };
}

/** One connected server plus what the registry needs to retry and report on it. */
interface ServerEntry {
  config: McpServerConfig;
  /** Absent while a server needs a login or failed to connect. */
  client?: Client;
  oauth: McpOAuth;
  tools: AgentTool[];
  lastError?: string;
}

interface DirState {
  signature: string;
  entries: ServerEntry[];
  loading?: Promise<void>;
}

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

/**
 * Owns MCP connections for one config directory (`mcp.json` / `.mcp.json` or a user's
 * `mcp/mcp.json`). Re-reads the file on every call and reconnects only when its contents
 * changed, so editing config takes effect on the next turn without restarting the assistant.
 */
export class McpRegistry {
  private readonly dirs = new Map<string, DirState>();

  private state(dir: string): DirState {
    let state = this.dirs.get(dir);
    if (!state) {
      state = { signature: "", entries: [] };
      this.dirs.set(dir, state);
    }
    return state;
  }

  async toolsFor(dir: string): Promise<AgentTool[]> {
    const file = mcpConfigFile(dir);
    const signature = file && existsSync(file) ? readFileSync(file, "utf8") : "";
    const state = this.state(dir);
    if (state.signature === signature && !state.loading) return state.entries.flatMap((entry) => entry.tools);
    if (state.loading) {
      await state.loading;
      return this.toolsFor(dir);
    }
    const load = this.load(dir, file, signature).finally(() => {
      state.loading = undefined;
    });
    state.loading = load;
    await load;
    return this.toolsFor(dir);
  }

  private async load(dir: string, file: string | undefined, signature: string): Promise<void> {
    const state = this.state(dir);
    await this.closeDir(dir);
    state.signature = signature;
    if (!file || !signature) return;

    let config: McpConfig;
    try {
      config = parseMcpConfig(JSON.parse(signature), file, dir);
    } catch (error) {
      console.error(`[mcp] ${file}: ${errorMessage(error)}`);
      return;
    }

    const used = new Set<string>();
    const label = dir.split(/[\\/]/).pop() || dir;
    for (const server of config.servers) {
      if (!isEnabled(config, server)) continue;
      const entry = await this.connectServer(dir, server, used);
      if (!entry) continue;
      state.entries.push(entry);
      console.log(`[mcp] dir=${label} server=${server.name} tools=${entry.tools.length}`);
    }
  }

  /** Connects one server. Failures are logged and recorded on the status list, never thrown. */
  private async connectServer(
    dir: string,
    server: McpServerConfig,
    used: Set<string>,
  ): Promise<ServerEntry | undefined> {
    const provider = new McpOAuthProvider(oauthStateFile(dir, server.name));
    const oauth = new McpOAuth(provider, server.url ?? "");
    let client: Client | undefined;
    try {
      await oauth.ensureFresh();
      client = await connect(server, oauth);
      const listed = await listTools(client, server.timeout);
      if (!listed.length) {
        console.log(`[mcp] dir=${dir} server=${server.name} tools=0 (closed)`);
        await client.close().catch(() => {});
        return undefined;
      }
      const entry: ServerEntry = { config: server, client, oauth, tools: [] };
      for (const tool of listed) {
        entry.tools.push(createTool(this, entry, tool, mcpToolName(server.name, tool.name, used)));
      }
      return entry;
    } catch (error) {
      await client?.close().catch(() => {});
      const message = errorMessage(error);
      const hint = error instanceof UnauthorizedError ? " (needs mcp_login)" : "";
      provider.recordError(`${message}${hint}`);
      console.error(`[mcp] dir=${dir} server=${server.name}: ${message}${hint}`);
      return { config: server, oauth, tools: [], lastError: `${message}${hint}` };
    }
  }

  /** Calls a tool, reconnecting the server once if the call fails on a dropped connection. */
  async callTool(entry: ServerEntry, toolName: string, args: Record<string, unknown>, signal?: AbortSignal) {
    const call = async () => {
      if (!entry.client) throw new Error(entry.lastError ?? "not connected");
      return entry.client.callTool({ name: toolName, arguments: args }, undefined, {
        signal,
        timeout: requestTimeout(entry.config),
      });
    };
    try {
      return await call();
    } catch (error) {
      if (signal?.aborted) throw error;
      const reconnected = await this.reconnect(entry);
      if (!reconnected) throw error;
      return await call();
    }
  }

  /** Reconnects the server behind an entry, with one retry after a short backoff. */
  private async reconnect(entry: ServerEntry): Promise<boolean> {
    await entry.client?.close().catch(() => {});
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await sleep(500 * 2 ** (attempt - 1));
      try {
        await entry.oauth.ensureFresh();
        entry.client = await connect(entry.config, entry.oauth);
        entry.lastError = undefined;
        return true;
      } catch (error) {
        entry.lastError = errorMessage(error);
      }
    }
    return false;
  }

  isConnected(dir: string, serverName: string): boolean {
    return Boolean(this.dirs.get(dir)?.entries.find((entry) => entry.config.name === serverName)?.client);
  }

  toolNames(dir: string, serverName: string): string[] {
    const entry = this.dirs.get(dir)?.entries.find((item) => item.config.name === serverName);
    return entry ? entry.tools.map((tool) => tool.name) : [];
  }

  lastError(dir: string, serverName: string): string | undefined {
    return this.dirs.get(dir)?.entries.find((item) => item.config.name === serverName)?.lastError;
  }

  /** Drops cached state for one directory so the next `toolsFor` re-reads and reconnects. */
  async reload(dir: string): Promise<void> {
    await this.closeDir(dir);
    this.dirs.delete(dir);
  }

  private async closeDir(dir: string): Promise<void> {
    const state = this.dirs.get(dir);
    if (!state) return;
    const entries = state.entries.splice(0);
    await Promise.allSettled(entries.map((entry) => entry.client?.close()));
  }

  async close(): Promise<void> {
    await Promise.allSettled([...this.dirs.keys()].map((dir) => this.closeDir(dir)));
    this.dirs.clear();
  }
}

function mcpText(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], details: {} };
}

/** Where a set of MCP servers lives: agent-wide `<agentDir>/mcp.json` or a user's own dir. */
export interface McpScope {
  /** Directory holding the config file (`mcp.json` / `.mcp.json`). */
  dir: string;
  /** Directory the loader uses for relative paths — the same as `dir`. */
  registry: McpRegistry;
}

function readConfig(dir: string): McpConfig {
  const file = mcpConfigFile(dir);
  if (!file) return { servers: [], disabled: new Set(), enabled: new Set() };
  return parseMcpConfig(JSON.parse(readFileSync(file, "utf8")), file, dir);
}

function configFileName(dir: string): string {
  return mcpConfigFile(dir) ?? join(dir, "mcp.json");
}

/** Writes a scope's config back to disk, creating the directory when needed. */
export function writeMcpConfig(dir: string, config: McpConfig): void {
  mkdirSync(dir, { recursive: true });
  const servers: Record<string, unknown> = {};
  for (const server of config.servers) {
    const entry: Record<string, unknown> = { type: server.type, enabled: server.enabled, timeout: server.timeout };
    if (server.command !== undefined) entry.command = server.command;
    if (server.args !== undefined) entry.args = server.args;
    if (server.env !== undefined) entry.env = server.env;
    if (server.cwd !== undefined) entry.cwd = server.cwd;
    if (server.url !== undefined) entry.url = server.url;
    if (server.headers !== undefined) entry.headers = server.headers;
    servers[server.name] = entry;
  }
  const payload: Record<string, unknown> = { mcpServers: servers };
  if (config.disabled.size) payload.disabledServers = [...config.disabled];
  if (config.enabled.size) payload.enabledServers = [...config.enabled];
  writeFileSync(configFileName(dir), `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

const McpListParams = Type.Object({});

const McpAddParams = Type.Object({
  name: Type.String({ description: "Server name; tools become mcp__<name>_<tool>" }),
  type: Type.Optional(Type.Union([Type.Literal("stdio"), Type.Literal("http"), Type.Literal("sse")])),
  command: Type.Optional(Type.String({ description: "stdio command, e.g. npx" })),
  args: Type.Optional(Type.Array(Type.String(), { description: "stdio arguments" })),
  env: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "stdio environment variables" })),
  cwd: Type.Optional(Type.String({ description: "stdio working directory (relative to the config dir)" })),
  url: Type.Optional(Type.String({ description: "http/sse URL" })),
  headers: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "http/sse request headers" })),
  timeout: Type.Optional(Type.Number({ description: "Request timeout in ms (default 30000; 0 disables)" })),
  enabled: Type.Optional(Type.Boolean()),
});

const McpRemoveParams = Type.Object({
  name: Type.String({ description: "Server name to remove" }),
});

const McpLoginParams = Type.Object({
  name: Type.String({ description: "Server name to authenticate" }),
  callback_url: Type.Optional(
    Type.String({ description: "The full callback URL from the browser's address bar after approving access" }),
  ),
});

const McpStatusParams = Type.Object({});

function serverSummary(config: McpConfig, server: McpServerConfig) {
  return { name: server.name, type: server.type, enabled: isEnabled(config, server) };
}

/**
 * List/add/remove tools for one scope. The agent-wide scope passes the agent directory,
 * the per-user scope passes the user's own MCP directory. `afterChange` closes stale
 * connections; the registry re-reads the file on the next turn anyway.
 */
export function mcpConfigTools(scope: McpScope, afterChange?: () => Promise<void>) {
  const { dir } = scope;
  const reload = async () => {
    await scope.registry.reload(dir);
    await afterChange?.();
  };

  const list: AgentTool<typeof McpListParams> = {
    name: "mcp_list",
    label: "MCP List",
    description: "List the MCP servers in this config. Changes take effect on the next turn.",
    parameters: McpListParams,
    execute: async () => {
      const config = readConfig(dir);
      return mcpText({
        servers: config.servers.map((server) => serverSummary(config, server)),
        disabledServers: [...config.disabled],
        enabledServers: [...config.enabled],
      });
    },
  };

  const add: AgentTool<typeof McpAddParams> = {
    name: "mcp_add",
    label: "MCP Add",
    description:
      "Add or replace an MCP server (stdio, http, or sse). It connects on the next turn; no restart needed. " +
      "Credentials can reference ${secret:NAME} (agent secrets) or ${VAR} (environment).",
    parameters: McpAddParams,
    execute: async (_id, params) => {
      const config = readConfig(dir);
      const entry: Record<string, unknown> = {};
      for (const key of ["type", "command", "args", "env", "cwd", "url", "headers", "timeout", "enabled"] as const) {
        if (params[key] !== undefined) entry[key] = params[key];
      }
      const name = params.name.trim();
      // Validate through the same parser the loader uses so bad configs fail here, not at connect.
      const parsed = parseMcpConfig({ mcpServers: { [name]: entry } }, "mcp.json", dir);
      const server = parsed.servers[0]!;
      writeMcpConfig(dir, {
        servers: [...config.servers.filter((existing) => existing.name !== name), server],
        disabled: config.disabled,
        enabled: config.enabled,
      });
      await reload();
      return mcpText({ success: true, server: { name: server.name, type: server.type } });
    },
  };

  const remove: AgentTool<typeof McpRemoveParams> = {
    name: "mcp_remove",
    label: "MCP Remove",
    description: "Remove an MCP server from this config. Takes effect on the next turn.",
    parameters: McpRemoveParams,
    execute: async (_id, params) => {
      const config = readConfig(dir);
      const name = params.name.trim();
      const servers = config.servers.filter((server) => server.name !== name);
      const removed = servers.length !== config.servers.length;
      const disabled = new Set([...config.disabled].filter((entry) => entry !== name));
      const enabled = new Set([...config.enabled].filter((entry) => entry !== name));
      const changed = removed || disabled.size !== config.disabled.size || enabled.size !== config.enabled.size;
      if (changed) {
        writeMcpConfig(dir, { servers, disabled, enabled });
        await reload();
      }
      return mcpText({ success: removed, name });
    },
  };

  return { list, add, remove };
}

/** Diagnostic snapshot: every server in the scope, its tools, last error, and token expiry. */
export function mcpStatusTool(scope: McpScope): AgentTool<typeof McpStatusParams> {
  return {
    name: "mcp_status",
    label: "MCP Status",
    description:
      "Show this config's MCP servers: connected tools, last error, OAuth token expiry, and whether a login is pending.",
    parameters: McpStatusParams,
    execute: async () => {
      const config = readConfig(scope.dir);
      const servers = [];
      for (const server of config.servers) {
        const provider = new McpOAuthProvider(oauthStateFile(scope.dir, server.name));
        const connected = scope.registry.isConnected(scope.dir, server.name);
        servers.push({
          name: server.name,
          type: server.type,
          enabled: isEnabled(config, server),
          connected,
          tools: scope.registry.toolNames(scope.dir, server.name),
          lastError: provider.lastError ?? scope.registry.lastError(scope.dir, server.name) ?? null,
          tokenExpiresAt: provider.expiresAt ? new Date(provider.expiresAt).toISOString() : null,
          hasRefreshToken: provider.hasRefreshToken,
          loginPending: Boolean(provider.pendingAuthorizationUrl),
        });
      }
      return mcpText({ servers });
    },
  };
}

/**
 * Drives the OAuth login for one server: first call returns the authorization URL,
 * the follow-up call accepts the callback URL the user pasted back.
 */
export function mcpLoginTool(scope: McpScope): AgentTool<typeof McpLoginParams> {
  return {
    name: "mcp_login",
    label: "MCP Login",
    description:
      "Authenticate this scope's HTTP/SSE MCP server with OAuth. Call with just the name to get an authorization URL; " +
      "then open it, approve, and call again with the full callback URL from the address bar.",
    parameters: McpLoginParams,
    execute: async (_id, params) => {
      const config = readConfig(scope.dir);
      const name = params.name.trim();
      const server = config.servers.find((entry) => entry.name === name);
      if (!server) return mcpText({ success: false, error: `no such MCP server: ${name}` });
      if (server.type === "stdio" || !server.url) {
        return mcpText({ success: false, error: `server ${name} is not an HTTP/SSE server` });
      }
      const provider = new McpOAuthProvider(oauthStateFile(scope.dir, server.name));
      const oauth = new McpOAuth(provider, server.url);

      if (params.callback_url) {
        try {
          await oauth.finish(params.callback_url);
        } catch (error) {
          provider.recordError(errorMessage(error));
          return mcpText({ success: false, error: errorMessage(error) });
        }
        await scope.registry.reload(scope.dir);
        const tools = await scope.registry.toolsFor(scope.dir);
        const connected = scope.registry.isConnected(scope.dir, server.name);
        return mcpText({
          success: connected,
          server: name,
          connected,
          tools: tools.length,
          error: connected ? undefined : (scope.registry.lastError(scope.dir, server.name) ?? "connection failed"),
        });
      }

      try {
        // Runs discovery + dynamic client registration; redirectToAuthorization stores the URL.
        await auth(provider, { serverUrl: server.url });
      } catch (error) {
        provider.recordError(errorMessage(error));
        return mcpText({ success: false, error: errorMessage(error) });
      }
      const url = provider.pendingAuthorizationUrl;
      if (!url) {
        return mcpText({ success: true, server: name, alreadyAuthorized: true });
      }
      return mcpText({
        success: true,
        server: name,
        authorizationUrl: url,
        next: "Open the URL, approve, then call mcp_login again with the full callback URL from the address bar.",
      });
    },
  };
}

/**
 * Back-compat shape for callers that only need the loaded tools and a close handle.
 */
export interface McpAgentConnection {
  tools: AgentTool[];
  servers: string[];
  close: () => Promise<void>;
}

/** Per-user MCP tools for one agent, sharing the agent's registry. */
export class UserMcpRegistry {
  constructor(
    private readonly agentDir: string,
    private readonly registry: McpRegistry = new McpRegistry(),
  ) {}

  toolsFor(userId: string): Promise<AgentTool[]> {
    return this.registry.toolsFor(userMcpDir(this.agentDir, userId));
  }

  close(): Promise<void> {
    return this.registry.close();
  }
}

/** Per-user MCP config lives beside that user's memory and skills. */
export function userMcpDir(agentDir: string, userId: string): string {
  return join(agentDir, "users", userId, "mcp");
}

export function userMcpConfigFile(agentDir: string, userId: string): string {
  return join(userMcpDir(agentDir, userId), "mcp.json");
}

/** Reads one user's MCP config, validating it without connecting. */
export function readUserMcpConfig(agentDir: string, userId: string): McpConfig {
  return readConfig(userMcpDir(agentDir, userId));
}

/** Writes one user's MCP config back to disk, creating the directory when needed. */
export function writeUserMcpConfig(agentDir: string, userId: string, config: McpConfig): void {
  writeMcpConfig(userMcpDir(agentDir, userId), config);
}

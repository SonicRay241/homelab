import { resolveAgentDir, resolveAgentsDir, resolveBasedir } from "./basedir.ts";
import { DEFAULT_TOOL_SCOPE, type ToolScope } from "./capabilities.ts";
import { DEFAULT_MEMORY_LIMITS, type MemoryLimits } from "./memory.ts";

export const REASONING_EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

/** pi's highest level; clients spell it `max`. */
export type PiThinkingLevel = Exclude<ReasoningEffort, "max">;

export function piThinkingLevel(effort: ReasoningEffort): PiThinkingLevel {
  return effort === "max" ? "xhigh" : effort;
}

/** Accepts `none` as an alias for `off`. */
export function normalizeReasoningEffort(value: string): ReasoningEffort | undefined {
  const normalized = value.trim().toLowerCase();
  if (normalized === "none") return "off";
  return (REASONING_EFFORTS as readonly string[]).includes(normalized)
    ? (normalized as ReasoningEffort)
    : undefined;
}

export interface OtelConfig {
  endpoint: string;
  serviceName: string;
}

export interface InfisicalConfig {
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  projectId: string;
  environment: string;
  secretPath: string;
}

export interface AssistantConfig {
  port: number;
  hostname: string;
  /** OpenAI-compatible backend base URL, e.g. https://host/v1 */
  apiUrl: string;
  /** Backend credential. Never exposed to clients. */
  apiKey: string;
  /** Model id sent to the backend. */
  modelId: string;
  /** Model ids advertised by /v1/models (aliases map to the backend model). */
  modelIds: string[];
  contextWindow: number;
  maxTokens: number;
  /** Whether the backend model accepts image input. Per-agent `config.yaml` may override. */
  vision: boolean;
  /** Estimated input-token cap for one request; 0 disables the check. */
  maxInputTokens: number;
  /** Fraction of contextWindow that triggers automatic compaction; 0 disables it. */
  compactionThreshold: number;
  /** Whether to compact automatically when the threshold is crossed. Per-agent overridable. */
  autoCompact: boolean;
  /** Number of recent conversation units kept verbatim after compaction. */
  compactionKeepTurns: number;
  /** Optional summarizer model id; empty uses the chat model. */
  compactionModel: string;
  /** Raw conversation turns retained for lookups before archiving to a document; 0 disables. */
  rawLogTurns: number;
  /** Character budgets for MEMORY.md and USER.md. Per-agent `config.yaml` may override. */
  memoryLimits: MemoryLimits;
  /** Root for agent configs, memory, sessions, workspaces, and handoffs. */
  basedir: string;
  /** `AGENTS` env allowlist: when non-empty only these agent ids boot. */
  agentsAllowlist: string[];
  /** Root directory holding one subdirectory per selectable agent. */
  agentsDir: string;
  agentDir: string;
  agentId: string;
  /** If non-empty, only these user ids may use this agent. */
  allowedUsers: string[];
  /** These user ids are always denied this agent. */
  deniedUsers: string[];
  /** Whether users may add their own MCP servers under `users/<user>/mcp.json`. */
  allowUserMcp: boolean;
  /** User ids allowed per-user MCP; empty allows every user of the agent. */
  userMcpAllowedUsers: string[];
  /** Whether users may manage this agent's shared MCP servers through the mcp_* tools. */
  allowAgentMcp: boolean;
  /** User ids allowed to manage the agent-wide MCP config; empty allows every user of the agent. */
  agentMcpAllowedUsers: string[];
  /** Which tools this agent may call. Re-read from `config.yaml` per request. */
  toolScope: ToolScope;
  infisical: InfisicalConfig;
  otel: OtelConfig | null;
  refreshMs: number;
  /** Default reasoning effort; `off` disables reasoning. */
  reasoningEffort: ReasoningEffort;
  /** Efforts clients may select per request; empty disables request selection. */
  allowedReasoningEfforts: ReasoningEffort[];
  /** Optional local fallback merged with Infisical secrets: client key -> user id. */
  staticKeys: Map<string, string>;
  /** User id the shared BOT_AGENT_API_KEY maps to; trusted to act for linked users. */
  botUser?: string | null;
}

const USER_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function isValidUserId(value: string): boolean {
  return USER_ID.test(value);
}

export function isUserAllowed(
  config: Pick<AssistantConfig, "allowedUsers" | "deniedUsers">,
  userId: string,
): boolean {
  if (config.deniedUsers.includes(userId)) return false;
  return config.allowedUsers.length === 0 || config.allowedUsers.includes(userId);
}

type McpGate = Pick<AssistantConfig, "allowedUsers" | "deniedUsers"> & {
  allow?: boolean;
  allowlist?: string[];
};

function mcpAllowed(gate: McpGate, userId: string): boolean {
  if (!gate.allow || !isUserAllowed(gate, userId)) return false;
  return gate.allowlist === undefined || gate.allowlist.length === 0 || gate.allowlist.includes(userId);
}

/** Per-user MCP is off unless `allowUserMcp` is on; an empty allowlist then allows every user of the agent. */
export function isUserMcpAllowed(
  config: Pick<AssistantConfig, "allowUserMcp" | "userMcpAllowedUsers" | "allowedUsers" | "deniedUsers">,
  userId: string,
): boolean {
  return mcpAllowed(
    { allowedUsers: config.allowedUsers, deniedUsers: config.deniedUsers, allow: config.allowUserMcp, allowlist: config.userMcpAllowedUsers },
    userId,
  );
}

/** Agent-wide MCP management affects every user of the agent, so it has its own flag and allowlist. */
export function isAgentMcpAllowed(
  config: Pick<AssistantConfig, "allowAgentMcp" | "agentMcpAllowedUsers" | "allowedUsers" | "deniedUsers">,
  userId: string,
): boolean {
  return mcpAllowed(
    { allowedUsers: config.allowedUsers, deniedUsers: config.deniedUsers, allow: config.allowAgentMcp, allowlist: config.agentMcpAllowedUsers },
    userId,
  );
}

function asBool(value: string | undefined): boolean {
  return value !== undefined && ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

/** OTEL is disabled when no endpoint is configured or explicitly disabled. */
export function loadOtelConfig(env: Record<string, string | undefined> = process.env): OtelConfig | null {
  const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  if (asBool(env.OTEL_SDK_DISABLED) || !endpoint) return null;
  return {
    endpoint: endpoint.replace(/\/+$/, ""),
    serviceName: env.OTEL_SERVICE_NAME?.trim() || "pi-assistant",
  };
}

function reasoningEffortEnv(): ReasoningEffort {
  const raw = process.env.REASONING_EFFORT?.trim();
  if (!raw) return "off";
  const effort = normalizeReasoningEffort(raw);
  if (!effort) throw new Error(`REASONING_EFFORT must be one of: ${REASONING_EFFORTS.join(", ")}`);
  return effort;
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function optional(name: string, fallback: string): string {
  return process.env[name]?.trim() || fallback;
}

function intEnv(name: string, fallback: number): number {
  const value = process.env[name]?.trim();
  if (!value) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number`);
  return Math.floor(n);
}

function nonNegativeIntEnv(name: string, fallback: number): number {
  const value = process.env[name]?.trim();
  if (!value) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer`);
  return n;
}

function ratioEnv(name: string, fallback: number): number {
  const value = process.env[name]?.trim();
  if (!value) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 1) throw new Error(`${name} must be between 0 and 1`);
  return n;
}

/**
 * Accepts either a JSON object ({"sk-key":"user"}), a JSON array
 * ([{"key":"sk-key","user":"alice"}]), or "key:user,key2:user2" pairs.
 */
export function parseApiKeys(raw: string | undefined): Map<string, string> {
  const keys = new Map<string, string>();
  const text = raw?.trim();
  if (!text) return keys;

  if (text.startsWith("{")) {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("ASSISTANT_API_KEYS object must map keys to user ids");
    }
    for (const [key, user] of Object.entries(parsed)) {
      if (typeof user !== "string") throw new Error("ASSISTANT_API_KEYS values must be user ids");
      keys.set(key.trim(), user.trim());
    }
  } else if (text.startsWith("[")) {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) throw new Error("ASSISTANT_API_KEYS array must contain {key,user}");
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") throw new Error("ASSISTANT_API_KEYS array entries must be objects");
      if (!("key" in entry) || !("user" in entry)) {
        throw new Error("ASSISTANT_API_KEYS array entries need string key and user");
      }
      const key: unknown = entry.key;
      const user: unknown = entry.user;
      if (typeof key !== "string" || typeof user !== "string") {
        throw new Error("ASSISTANT_API_KEYS array entries need string key and user");
      }
      keys.set(key.trim(), user.trim());
    }
  } else {
    for (const pair of text.split(/[,;]\s*/)) {
      if (!pair) continue;
      const separator = pair.includes(":") ? ":" : "=";
      const index = pair.indexOf(separator);
      if (index < 0) {
        keys.set(pair.trim(), "default");
        continue;
      }
      keys.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim() || "default");
    }
  }

  for (const [key, user] of keys) {
    if (key.length < 12) throw new Error("ASSISTANT_API_KEYS contains a key shorter than 12 characters");
    if (!USER_ID.test(user)) throw new Error(`Invalid user id ${JSON.stringify(user)}; use [A-Za-z0-9_-], max 64 chars`);
  }
  return keys;
}

/** Infisical connection from env; null when any required variable is missing (bot instance uses this). */
export function loadInfisicalConfig(env: Record<string, string | undefined> = process.env): InfisicalConfig | null {
  const baseUrl = env.INFISICAL_BASE_URL?.trim();
  const clientId = env.INFISICAL_CLIENT_ID?.trim();
  const clientSecret = env.INFISICAL_CLIENT_SECRET?.trim();
  const projectId = env.INFISICAL_PROJECT_ID?.trim();
  const environment = env.INFISICAL_ENV?.trim();
  if (!baseUrl || !clientId || !clientSecret || !projectId || !environment) return null;
  return {
    baseUrl: baseUrl.replace(/\/+$/, ""),
    clientId,
    clientSecret,
    projectId,
    environment,
    secretPath: env.INFISICAL_SECRET_PATH?.trim() || "/",
  };
}

export function loadConfig(): AssistantConfig {
  const staticKeys = parseApiKeys(process.env.ASSISTANT_API_KEYS);
  const single = process.env.ASSISTANT_API_KEY?.trim();
  if (single) {
    if (single.length < 12) throw new Error("ASSISTANT_API_KEY must be at least 12 characters");
    const user = process.env.ASSISTANT_USER?.trim() || "default";
    if (!USER_ID.test(user)) throw new Error(`Invalid ASSISTANT_USER ${JSON.stringify(user)}`);
    staticKeys.set(single, user);
  }
  // The shared bot key is a client key on the main API; the bot sends it as its bearer token.
  let botUser: string | null = null;
  const botKey = process.env.BOT_AGENT_API_KEY?.trim();
  if (botKey) {
    if (botKey.length < 12) throw new Error("BOT_AGENT_API_KEY must be at least 12 characters");
    const configuredBotUser = process.env.BOT_AGENT_USER?.trim() || "bot";
    if (!USER_ID.test(configuredBotUser)) throw new Error(`Invalid BOT_AGENT_USER ${JSON.stringify(configuredBotUser)}`);
    staticKeys.set(botKey, configuredBotUser);
    botUser = configuredBotUser;
  }

  const modelId = (process.env.MODEL?.trim() || "beam:cloud");
  const aliases = (process.env.MODEL_ALIASES ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const modelIds = Array.from(new Set([modelId, ...aliases]));

  const agentId = process.env.AGENT_ID?.trim() || "default";
  const contextWindow = intEnv("CONTEXT_WINDOW", 128_000);
  // No MAX_TOKENS: advertise the whole window rather than a guessed 8192. Clients read
  // `max_output_tokens` from /v1/models and cap generation there, so a low default
  // silently truncates long answers; the backend still enforces the model's real limit.
  const maxTokens = Math.min(intEnv("MAX_TOKENS", contextWindow), contextWindow);
  if (!isValidUserId(agentId)) throw new Error(`Invalid AGENT_ID ${JSON.stringify(agentId)}`);
  const basedir = resolveBasedir();
  const agentsDir = resolveAgentsDir(basedir);
  const agentsAllowlist = (process.env.AGENTS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  const agentDir = resolveAgentDir(basedir, agentsDir, agentId);

  return {
    port: intEnv("PORT", 8787),
    hostname: process.env.BIND_HOST?.trim() || "0.0.0.0",
    apiUrl: required("BASE_API_URL").replace(/\/+$/, ""),
    apiKey: required("API_KEY"),
    modelId,
    modelIds,
    contextWindow,
    maxTokens,
    vision: false,
    maxInputTokens: nonNegativeIntEnv("MAX_INPUT_TOKENS", 0),
    compactionThreshold: ratioEnv("COMPACTION_THRESHOLD", 0.75),
    autoCompact: process.env.AUTO_COMPACT?.trim() ? asBool(process.env.AUTO_COMPACT) : true,
    compactionKeepTurns: Math.max(1, intEnv("COMPACTION_KEEP_TURNS", 5)),
    compactionModel: process.env.COMPACTION_MODEL?.trim() || "",
    rawLogTurns: nonNegativeIntEnv("RAW_LOG_TURNS", 250),
    memoryLimits: { ...DEFAULT_MEMORY_LIMITS },
    basedir,
    agentsDir,
    agentsAllowlist,
    agentDir,
    agentId,
    allowedUsers: [],
    deniedUsers: [],
    allowUserMcp: false,
    userMcpAllowedUsers: [],
    allowAgentMcp: false,
    agentMcpAllowedUsers: [],
    toolScope: { ...DEFAULT_TOOL_SCOPE },
    otel: loadOtelConfig(),
    reasoningEffort: reasoningEffortEnv(),
    allowedReasoningEfforts: [],
    infisical: {
      baseUrl: required("INFISICAL_BASE_URL").replace(/\/+$/, ""),
      clientId: required("INFISICAL_CLIENT_ID"),
      clientSecret: required("INFISICAL_CLIENT_SECRET"),
      projectId: required("INFISICAL_PROJECT_ID"),
      environment: required("INFISICAL_ENV"),
      secretPath: optional("INFISICAL_SECRET_PATH", "/"),
    },
    refreshMs: Math.max(1_000, intEnv("TOKEN_REFRESH_MS", 60_000)),
    staticKeys,
    botUser,
  };
}

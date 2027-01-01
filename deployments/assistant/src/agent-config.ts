import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  isValidUserId,
  normalizeReasoningEffort,
  REASONING_EFFORTS,
  type AssistantConfig,
  type ReasoningEffort,
} from "./config.ts";
import { isRecord } from "./guards.ts";
import { DEFAULT_TOOL_SCOPE, normalizeShellTier, SHELL_TIERS, type ShellTier, type ToolScope } from "./capabilities.ts";

export const AGENT_CONFIG_FILE = "config.yaml";
const ALLOWED_KEYS = new Set([
  "apiUrl",
  "apiKey",
  "model",
  "vision",
  "maxTokens",
  "maxInputTokens",
  "compactionThreshold",
  "autoCompact",
  "compactionKeepTurns",
  "compactionModel",
  "rawLogTurns",
  "memoryLimit",
  "userLimit",
  "allowedUsers",
  "deniedUsers",
  "allowUserMcp",
  "userMcpAllowedUsers",
  "allowAgentMcp",
  "agentMcpAllowedUsers",
  "reasoningEffort",
  "allowedReasoningEfforts",
  "shell",
  "tools",
  // Bot-mode knobs: read hot by the bot process itself from this same file.
  "botHistoryLimit",
  "botContextHours",
  "botCommandPrefix",
]);

export interface AgentOverrides {
  apiUrl?: string;
  apiKey?: string;
  model?: string;
  vision?: boolean;
  /** Output token cap declared to the backend model; per-agent default per response. */
  maxTokens?: number;
  maxInputTokens?: number;
  compactionThreshold?: number;
  autoCompact?: boolean;
  compactionKeepTurns?: number;
  compactionModel?: string;
  rawLogTurns?: number;
  /** Character budget for MEMORY.md. */
  memoryLimit?: number;
  /** Character budget for USER.md. */
  userLimit?: number;
  allowedUsers?: string[];
  deniedUsers?: string[];
  allowUserMcp?: boolean;
  userMcpAllowedUsers?: string[];
  allowAgentMcp?: boolean;
  agentMcpAllowedUsers?: string[];
  reasoningEffort?: ReasoningEffort;
  allowedReasoningEfforts?: ReasoningEffort[];
  shell?: ShellTier;
  tools?: Partial<Pick<ToolScope, "allow" | "deny" | "mcpDeny">>;
}

function userList(value: unknown, key: string, file: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${file}: ${key} must be an array of user ids`);
  const users: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") throw new Error(`${file}: ${key} entries must be strings`);
    const user = entry.trim();
    if (!isValidUserId(user)) {
      throw new Error(`${file}: ${key} contains an invalid user id ${JSON.stringify(user)}`);
    }
    users.push(user);
  }
  return Array.from(new Set(users));
}

function reasoningEffortValue(value: unknown, key: string, file: string): ReasoningEffort {
  if (typeof value !== "string") throw new Error(`${file}: ${key} must be a string`);
  const effort = normalizeReasoningEffort(value);
  if (!effort) throw new Error(`${file}: ${key} must be one of: ${REASONING_EFFORTS.join(", ")}`);
  return effort;
}

function reasoningEffortList(value: unknown, key: string, file: string): ReasoningEffort[] {
  if (!Array.isArray(value)) throw new Error(`${file}: ${key} must be an array of efforts`);
  return Array.from(new Set(value.map((entry) => reasoningEffortValue(entry, key, file))));
}

function positiveInteger(value: unknown, key: string, file: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(`${file}: ${key} must be a positive integer`);
  }
  return value;
}

function stringValue(value: unknown, key: string, file: string): string {
  if (typeof value !== "string") throw new Error(`${file}: ${key} must be a string`);
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${file}: ${key} must not be empty`);
  return trimmed;
}

function booleanValue(value: unknown, key: string, file: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${file}: ${key} must be true or false`);
  return value;
}

/**
 * Reads optional per-agent backend overrides from `<agentDir>/config.yaml`.
 * `.env` stays authoritative for everything not listed here; a missing file is fine.
 * The file is gitignored because `apiKey` is usually a secret.
 */
export function loadAgentOverrides(agentDir: string): AgentOverrides {
  const file = join(agentDir, AGENT_CONFIG_FILE);
  if (!existsSync(file)) return {};

  const raw = readFileSync(file, "utf8");
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${file}: invalid YAML: ${message}`);
  }
  if (parsed === null || parsed === undefined) return {};
  if (!isRecord(parsed)) throw new Error(`${file}: expected a YAML mapping`);

  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new Error(`${file}: unknown key ${JSON.stringify(key)} (allowed: ${[...ALLOWED_KEYS].join(", ")})`);
    }
  }

  const overrides: AgentOverrides = {};
  if ("apiUrl" in parsed) overrides.apiUrl = stringValue(parsed.apiUrl, "apiUrl", file).replace(/\/+$/, "");
  if ("apiKey" in parsed) overrides.apiKey = stringValue(parsed.apiKey, "apiKey", file);
  if ("model" in parsed) overrides.model = stringValue(parsed.model, "model", file);
  if ("vision" in parsed) overrides.vision = booleanValue(parsed.vision, "vision", file);
  if ("maxTokens" in parsed) overrides.maxTokens = positiveInteger(parsed.maxTokens, "maxTokens", file);
  if ("maxInputTokens" in parsed) {
    const value = parsed.maxInputTokens;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
      throw new Error(`${file}: maxInputTokens must be a non-negative integer`);
    }
    overrides.maxInputTokens = value;
  }
  if ("compactionThreshold" in parsed) {
    const value = parsed.compactionThreshold;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
      throw new Error(`${file}: compactionThreshold must be between 0 and 1`);
    }
    overrides.compactionThreshold = value;
  }
  if ("autoCompact" in parsed) overrides.autoCompact = booleanValue(parsed.autoCompact, "autoCompact", file);
  if ("compactionKeepTurns" in parsed) {
    const value = parsed.compactionKeepTurns;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
      throw new Error(`${file}: compactionKeepTurns must be a positive integer`);
    }
    overrides.compactionKeepTurns = value;
  }
  if ("compactionModel" in parsed) overrides.compactionModel = stringValue(parsed.compactionModel, "compactionModel", file);
  if ("rawLogTurns" in parsed) {
    const value = parsed.rawLogTurns;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
      throw new Error(`${file}: rawLogTurns must be a non-negative integer`);
    }
    overrides.rawLogTurns = value;
  }
  if ("memoryLimit" in parsed) overrides.memoryLimit = positiveInteger(parsed.memoryLimit, "memoryLimit", file);
  if ("userLimit" in parsed) overrides.userLimit = positiveInteger(parsed.userLimit, "userLimit", file);
  if ("allowedUsers" in parsed) overrides.allowedUsers = userList(parsed.allowedUsers, "allowedUsers", file);
  if ("deniedUsers" in parsed) overrides.deniedUsers = userList(parsed.deniedUsers, "deniedUsers", file);
  if ("allowUserMcp" in parsed) overrides.allowUserMcp = booleanValue(parsed.allowUserMcp, "allowUserMcp", file);
  if ("userMcpAllowedUsers" in parsed) {
    overrides.userMcpAllowedUsers = userList(parsed.userMcpAllowedUsers, "userMcpAllowedUsers", file);
  }
  if ("allowAgentMcp" in parsed) overrides.allowAgentMcp = booleanValue(parsed.allowAgentMcp, "allowAgentMcp", file);
  if ("agentMcpAllowedUsers" in parsed) {
    overrides.agentMcpAllowedUsers = userList(parsed.agentMcpAllowedUsers, "agentMcpAllowedUsers", file);
  }
  if ("reasoningEffort" in parsed) {
    overrides.reasoningEffort = reasoningEffortValue(parsed.reasoningEffort, "reasoningEffort", file);
  }
  if ("allowedReasoningEfforts" in parsed) {
    overrides.allowedReasoningEfforts = reasoningEffortList(
      parsed.allowedReasoningEfforts,
      "allowedReasoningEfforts",
      file,
    );
  }
  if ("shell" in parsed) {
    const tier = normalizeShellTier(stringValue(parsed.shell, "shell", file));
    if (!tier) throw new Error(`${file}: shell must be one of: ${SHELL_TIERS.join(", ")}`);
    overrides.shell = tier;
  }
  if ("tools" in parsed) {
    if (!isRecord(parsed.tools)) throw new Error(`${file}: tools must be a mapping`);
    const allowedKeys: Record<string, true> = { allow: true, deny: true, mcpDeny: true };
    for (const key of Object.keys(parsed.tools)) {
      if (!allowedKeys[key]) {
        throw new Error(`${file}: unknown key tools.${key} (allowed: ${Object.keys(allowedKeys).join(", ")})`);
      }
    }
    const tools: Partial<Pick<ToolScope, "allow" | "deny" | "mcpDeny">> = {};
    if ("allow" in parsed.tools) tools.allow = toolPatternList(parsed.tools.allow, "tools.allow", file);
    if ("deny" in parsed.tools) tools.deny = toolPatternList(parsed.tools.deny, "tools.deny", file);
    if ("mcpDeny" in parsed.tools) tools.mcpDeny = toolPatternList(parsed.tools.mcpDeny, "tools.mcpDeny", file);
    overrides.tools = tools;
  }
  return overrides;
}

/** Applies agent overrides on top of the required `.env` defaults without mutating the base config. */
export function applyAgentOverrides(config: AssistantConfig, overrides: AgentOverrides): AssistantConfig {
  const modelId = overrides.model ?? config.modelId;
  return {
    ...config,
    apiUrl: overrides.apiUrl ?? config.apiUrl,
    apiKey: overrides.apiKey ?? config.apiKey,
    modelId,
    vision: overrides.vision ?? config.vision,
    maxTokens: overrides.maxTokens ?? config.maxTokens,
    maxInputTokens: overrides.maxInputTokens ?? config.maxInputTokens,
    compactionThreshold: overrides.compactionThreshold ?? config.compactionThreshold,
    autoCompact: overrides.autoCompact ?? config.autoCompact,
    compactionKeepTurns: overrides.compactionKeepTurns ?? config.compactionKeepTurns,
    compactionModel: overrides.compactionModel ?? config.compactionModel,
    rawLogTurns: overrides.rawLogTurns ?? config.rawLogTurns,
    memoryLimits: {
      memory: overrides.memoryLimit ?? config.memoryLimits.memory,
      user: overrides.userLimit ?? config.memoryLimits.user,
    },
    allowedUsers: overrides.allowedUsers ?? config.allowedUsers,
    deniedUsers: overrides.deniedUsers ?? config.deniedUsers,
    allowUserMcp: overrides.allowUserMcp ?? config.allowUserMcp,
    userMcpAllowedUsers: overrides.userMcpAllowedUsers ?? config.userMcpAllowedUsers,
    allowAgentMcp: overrides.allowAgentMcp ?? config.allowAgentMcp,
    agentMcpAllowedUsers: overrides.agentMcpAllowedUsers ?? config.agentMcpAllowedUsers,
    reasoningEffort: overrides.reasoningEffort ?? config.reasoningEffort,
    allowedReasoningEfforts: overrides.allowedReasoningEfforts ?? config.allowedReasoningEfforts,
    toolScope: {
      shell: overrides.shell ?? config.toolScope.shell,
      allow: overrides.tools?.allow ?? config.toolScope.allow,
      deny: overrides.tools?.deny ?? config.toolScope.deny,
      mcpDeny: overrides.tools?.mcpDeny ?? config.toolScope.mcpDeny,
    },
    // A model override replaces the advertised list; env aliases belong to the default model.
    modelIds: overrides.model ? [modelId] : config.modelIds,
  };
}

function toolPatternList(value: unknown, key: string, file: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new Error(`${file}: ${key} must be an array of strings`);
  }
  return Array.from(new Set(value.map((entry) => entry.trim()).filter(Boolean)));
}

/**
 * Re-reads the tool scope from `<agentDir>/config.yaml` on every request so tightening
 * or loosening a capability takes effect immediately. A broken file keeps the last good
 * scope rather than silently falling back to full access.
 */
export function loadToolScope(agentDir: string, previous: ToolScope): ToolScope {
  const file = join(agentDir, AGENT_CONFIG_FILE);
  if (!existsSync(file)) return DEFAULT_TOOL_SCOPE;
  try {
    const raw = readFileSync(file, "utf8");
    const parsed: unknown = Bun.YAML.parse(raw) ?? {};
    if (!isRecord(parsed)) throw new Error(`${file}: expected a YAML mapping`);
    const shell = "shell" in parsed ? normalizeShellTier(String(parsed.shell)) : undefined;
    if ("shell" in parsed && !shell) throw new Error(`${file}: shell must be one of: ${SHELL_TIERS.join(", ")}`);
    const tools = isRecord(parsed.tools) ? parsed.tools : {};
    return {
      shell: shell ?? DEFAULT_TOOL_SCOPE.shell,
      allow: "allow" in tools ? toolPatternList(tools.allow, "tools.allow", file) : [],
      deny: "deny" in tools ? toolPatternList(tools.deny, "tools.deny", file) : [],
      mcpDeny: "mcpDeny" in tools ? toolPatternList(tools.mcpDeny, "tools.mcpDeny", file) : [],
    };
  } catch (error) {
    console.error(`[capabilities] ${error instanceof Error ? error.message : String(error)}; keeping previous scope`);
    return previous;
  }
}

/** Writes the agent's config.yaml from parsed overrides (used by the CLI). */
export function writeAgentOverrides(agentDir: string, overrides: AgentOverrides): void {
  mkdirSync(agentDir, { recursive: true });
  const clean = Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined));
  writeFileSync(join(agentDir, AGENT_CONFIG_FILE), Bun.YAML.stringify(clean, null, 2), "utf8");
}

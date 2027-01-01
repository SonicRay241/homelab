import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveAgentDir, resolveAgentsDir, resolveBasedir } from "../basedir.ts";
import { keyHash } from "../auth/users.ts";
import { isRecord } from "../guards.ts";
import type { BotConfig } from "./types.ts";

/** Knobs re-read per message instead of only at boot, mirroring the hot-read tool scope. */
export interface BotKnobs {
  historyLimit: number;
  contextHours: number;
  commandPrefix: string;
}

/** Bot-owned file next to the agent's config.yaml; the API's strict config.yaml is left alone. */
export const BOT_KNOBS_FILE = "bot.yaml";

/**
 * Re-reads the bot's tuning knobs from `<agentDir>/bot.yaml` on every message,
 * so a context-window tweak needs no restart. A missing file or a bad value
 * keeps the boot value from the env. Lives in its own file because the API
 * reads `<agentDir>/config.yaml` with a strict key allowlist.
 */
export function loadBotKnobs(agentDir: string, fallback: BotKnobs): BotKnobs {
  const file = join(agentDir, BOT_KNOBS_FILE);
  if (!existsSync(file)) return fallback;
  try {
    const parsed: unknown = Bun.YAML.parse(readFileSync(file, "utf8")) ?? {};
    if (!isRecord(parsed)) return fallback;
    const next: BotKnobs = { ...fallback };
    const historyLimit = Number(parsed.historyLimit);
    if (Number.isFinite(historyLimit) && historyLimit > 0) next.historyLimit = Math.min(100, Math.floor(historyLimit));
    const contextHours = Number(parsed.contextHours);
    if (Number.isFinite(contextHours) && contextHours > 0) next.contextHours = Math.min(168, Math.floor(contextHours));
    const commandPrefix = typeof parsed.commandPrefix === "string" ? parsed.commandPrefix.trim() : "";
    if (commandPrefix) next.commandPrefix = commandPrefix;
    return next;
  } catch (error) {
    console.error(`[bot] ${error instanceof Error ? error.message : String(error)}; keeping previous bot knobs`);
    return fallback;
  }
}

function required(env: Record<string, string | undefined>, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function positiveInt(env: Record<string, string | undefined>, name: string, fallback: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number`);
  return Math.min(max, Math.floor(n));
}

/**
 * Bot instance config. The main API and the bot share `BOT_AGENT_API_KEY`:
 * the bot presents it as its bearer token and the API accepts it as a client
 * key mapping to a user (BOT_AGENT_USER, default "bot").
 */
export function loadBotConfig(env: Record<string, string | undefined> = process.env): BotConfig {
  const mode = required(env, "BOT_MODE").toLowerCase();
  const token = required(env, "BOT_TOKEN");
  const agent = required(env, "BOT_AGENT");
  const apiKey = required(env, "BOT_AGENT_API_KEY");
  const basedir = resolveBasedir(env.BASEDIR);
  const stateFile = env.BOT_STATE_FILE?.trim() || join(basedir, "bot", `${mode}.json`);
  const agentDir = resolveAgentDir(basedir, resolveAgentsDir(basedir, env.AGENTS_DIR), agent, env.AGENT_DIR);
  // The bot's images land in the same workspace the agent's `read` tool sees:
  // the main API scopes workspaces by the client key hash of the shared bot key.
  const workspaceRoot = env.BOT_WORKSPACE?.trim() || join(agentDir, `user-${keyHash(apiKey)}`);
  return {
    mode,
    token,
    agent,
    apiUrl: required(env, "BOT_AGENT_API_URL").replace(/\/+$/, ""),
    apiKey,
    historyLimit: positiveInt(env, "BOT_HISTORY_LIMIT", 20, 100),
    ownerId: env.OWNER_ID?.trim() || "",
    commandPrefix: env.BOT_COMMAND_PREFIX?.trim() || "!",
    contextHours: positiveInt(env, "BOT_CONTEXT_HOURS", 24, 168),
    workspaceRoot,
    stateFile,
    agentDir,
  };
}

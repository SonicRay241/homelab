import { join } from "node:path";
import { resolveAgentDir, resolveAgentsDir, resolveBasedir } from "../basedir.ts";
import { keyHash } from "../auth/users.ts";
import type { BotConfig } from "./types.ts";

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
  // The bot's images land in the same workspace the agent's `read` tool sees:
  // the main API scopes workspaces by the client key hash of the shared bot key.
  const workspaceRoot =
    env.BOT_WORKSPACE?.trim() ||
    join(
      resolveAgentDir(basedir, resolveAgentsDir(basedir, env.AGENTS_DIR), agent, env.AGENT_DIR),
      `user-${keyHash(apiKey)}`,
    );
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
  };
}

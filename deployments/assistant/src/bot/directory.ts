import { createInfisicalClient, type InfisicalClient } from "../auth/infisical.ts";
import { UserRegistry } from "../auth/users.ts";
import { loadInfisicalConfig, parseApiKeys } from "../config.ts";

/**
 * Bot-side view of the API's key registry: maps a pi user id to the short key
 * hash the API uses for that user's sessions and workspaces. Built from the
 * same Infisical env the API reads, so the bot computes the same hash the API
 * resolves for a linked user (the hash of that user's own client key).
 *
 * Falls back to an empty directory when Infisical is not configured; callers
 * then use the deterministic `bot:<user>` hash, matching the API fallback.
 */
export interface BotUserDirectory {
  hashFor(userId: string): string | null;
  start(): Promise<void>;
  stop(): void;
}

export function createBotUserDirectory(env: Record<string, string | undefined> = process.env): BotUserDirectory | null {
  const infisical = loadInfisicalConfig(env);
  // Match the API's own static key handling (ASSISTANT_API_KEYS / ASSISTANT_API_KEY)
  // so a user keyed statically resolves to the same hash on both sides.
  const staticKeys = parseApiKeys(env.ASSISTANT_API_KEYS);
  const single = env.ASSISTANT_API_KEY?.trim();
  if (single && single.length >= 12) {
    staticKeys.set(single, env.ASSISTANT_USER?.trim() || "default");
  }
  if (!infisical && staticKeys.size === 0) return null;
  const refreshMs = Math.max(1_000, Number(env.TOKEN_REFRESH_MS ?? 60_000) || 60_000);
  // Without Infisical the client rejects refreshes; static keys stay in the map.
  const client: InfisicalClient = infisical
    ? createInfisicalClient(infisical)
    : { listSecrets: () => Promise.reject(new Error("Infisical is not configured for the bot")) };
  const registry = new UserRegistry(client, refreshMs, staticKeys);
  return {
    hashFor: (userId) => registry.hashFor(userId),
    start: async () => {
      if (infisical) await registry.start();
    },
    stop: () => registry.stop(),
  };
}

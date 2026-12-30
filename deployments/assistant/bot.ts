import { loadBotConfig } from "./src/bot/config.ts";
import { createBotRuntime } from "./src/bot/core.ts";
import { createDiscordAdapter } from "./src/bot/discord.ts";
import { createBotUserDirectory } from "./src/bot/directory.ts";
import type { BotAdapter } from "./src/bot/types.ts";

const config = loadBotConfig();
const directory = createBotUserDirectory();
if (directory) await directory.start();

function adapterFor(mode: string): BotAdapter {
  if (mode === "discord") return createDiscordAdapter(config.token);
  throw new Error(`BOT_MODE ${JSON.stringify(mode)} is not supported yet; available: discord`);
}

const adapter = adapterFor(config.mode);
const runtime = createBotRuntime(config, adapter, {
  directoryHash: directory ? (userId) => directory.hashFor(userId) : undefined,
});

await runtime.start();
console.log(
  `pi-assistant bot mode=${config.mode} agent=${config.agent} api=${config.apiUrl} ` +
    `history=${config.historyLimit} tools=${runtime.tools.map((tool) => tool.name).join(",")}`,
);

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log(`pi-assistant bot ${signal} received, shutting down`);
  await runtime.stop();
  directory?.stop();
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

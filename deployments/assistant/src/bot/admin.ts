import { isValidUserId } from "../config.ts";
import type { BotStateStore } from "./store.ts";
import type { BotMessage } from "./types.ts";

export const DEFAULT_COMMAND_PREFIX = "!";

const HELP = [
  "**Bot commands**",
  "`!help` — show this message",
  "`!whoami` — show your link and access status",
  "`!link <pi-user>` — link yourself to a pi-assistant user",
  "`!unlink` — remove your link",
  "Admin only:",
  "`!link <platform-user-id> <pi-user>` / `!unlink <platform-user-id>`",
  "`!allow <platform-user-id> [guild-id]` — allowlist a user (global, or in one guild)",
  "`!deny <platform-user-id> [guild-id]` — remove from the allowlist",
  "`!allowlist` — show the allowlist",
  "`!conv <key>` — set this chat's conversation key (`!conv reset` clears it)",
  "`!thread` — answer in a thread off the triggering message (`!thread off` disables)",
].join("\n");

export interface AdminResult {
  /** Reply to send back to the chat, or null when the message was not a command. */
  reply: string | null;
  /** True when the command was handled and must not reach the agent. */
  handled: boolean;
}

function isOwner(config: { ownerId: string }, message: BotMessage): boolean {
  return config.ownerId !== "" && message.authorId === config.ownerId;
}

/**
 * Handles bot admin commands. Returns `{ handled: false }` for ordinary chat
 * messages; a handled command never reaches the agent.
 */
export function handleAdminCommand(options: {
  message: BotMessage;
  config: { ownerId: string; commandPrefix?: string };
  store: BotStateStore;
}): AdminResult {
  const { message, config, store } = options;
  const prefix = config.commandPrefix?.trim() || DEFAULT_COMMAND_PREFIX;
  const text = message.text.trim();
  if (!text.startsWith(prefix)) return { reply: null, handled: false };
  const [rawCommand, ...args] = text.slice(prefix.length).trim().split(/\s+/);
  const command = (rawCommand ?? "").toLowerCase();
  const owner = isOwner(config, message);

  switch (command) {
    case "help":
      return { handled: true, reply: HELP };

    case "whoami": {
      const linked = store.linkedUser(message.authorId);
      const allowed = store.isAllowed(message.authorId, message.guildId);
      return {
        handled: true,
        reply: `user id: \`${message.authorId}\` · linked: ${linked ? `\`${linked}\`` : "none"} · allowed: ${allowed ? "yes" : "no"}${owner ? " · owner" : ""}`,
      };
    }

    case "link": {
      // `!link <pi-user>` links the sender; `!link <platform-id> <pi-user>` is owner-only.
      if (args.length >= 2) {
        if (!owner) return { handled: true, reply: "Only the bot owner can link other users." };
        const [platformUserId, piUserId] = args as [string, string];
        if (!isValidUserId(piUserId)) return { handled: true, reply: `Invalid pi user id: \`${piUserId}\`` };
        store.link(platformUserId, piUserId);
        return { handled: true, reply: `Linked platform user \`${platformUserId}\` to pi user \`${piUserId}\`.` };
      }
      const piUserId = args[0];
      if (!piUserId) return { handled: true, reply: "Usage: `!link <pi-user>`" };
      if (!isValidUserId(piUserId)) return { handled: true, reply: `Invalid pi user id: \`${piUserId}\`` };
      if (!owner && !store.isAllowed(message.authorId, message.guildId)) {
        return { handled: true, reply: "You are not allowed to use this bot." };
      }
      store.link(message.authorId, piUserId);
      return { handled: true, reply: `Linked you to pi user \`${piUserId}\`.` };
    }

    case "unlink": {
      const platformUserId = args[0] ?? message.authorId;
      if (platformUserId !== message.authorId && !owner) {
        return { handled: true, reply: "Only the bot owner can unlink other users." };
      }
      const removed = store.unlink(platformUserId);
      return {
        handled: true,
        reply: removed ? `Unlinked \`${platformUserId}\`.` : `No link found for \`${platformUserId}\`.`,
      };
    }

    case "allow": {
      if (!owner) return { handled: true, reply: "Only the bot owner can change the allowlist." };
      const target = args[0];
      if (!target) return { handled: true, reply: "Usage: `!allow <platform-user-id> [guild-id]`" };
      const guildId = args[1];
      store.allowUser(target, guildId);
      return {
        handled: true,
        reply: guildId
          ? `Allowed \`${target}\` in guild \`${guildId}\`.`
          : `Allowed \`${target}\` globally.`,
      };
    }

    case "deny": {
      if (!owner) return { handled: true, reply: "Only the bot owner can change the allowlist." };
      const target = args[0];
      if (!target) return { handled: true, reply: "Usage: `!deny <platform-user-id> [guild-id]`" };
      const guildId = args[1];
      const removed = store.denyUser(target, guildId);
      return {
        handled: true,
        reply: removed
          ? `Removed \`${target}\` from ${guildId ? `guild \`${guildId}\`` : "the global"} allowlist.`
          : `\`${target}\` was not in that allowlist.`,
      };
    }

    case "allowlist": {
      if (!owner) return { handled: true, reply: "Only the bot owner can view the allowlist." };
      const snapshot = store.snapshot().allow;
      const lines: string[] = [];
      lines.push(snapshot.global.length ? `Global: ${snapshot.global.map((id) => `\`${id}\``).join(", ")}` : "Global: (empty)");
      for (const [guildId, users] of Object.entries(snapshot.groups)) {
        if (!users.length) continue;
        lines.push(`Guild \`${guildId}\`: ${users.map((id) => `\`${id}\``).join(", ")}`);
      }
      if (!snapshot.groups || Object.keys(snapshot.groups).length === 0) lines.push("No per-guild entries.");
      if (snapshot.global.length === 0 && Object.keys(snapshot.groups).length === 0) {
        lines.push("The allowlist is empty: everyone can use the bot.");
      }
      return { handled: true, reply: lines.join("\n") };
    }

    case "conv": {
      if (!owner) return { handled: true, reply: "Only the bot owner can change conversation keys." };
      const key = args[0];
      if (!key) {
        return { handled: true, reply: `This chat's conversation key: \`${store.chat(message.chatId).conversationKey}\`` };
      }
      if (key === "reset") {
        store.setConversationKey(message.chatId, message.chatId);
        return { handled: true, reply: `Conversation key reset to \`${message.chatId}\`.` };
      }
      store.setConversationKey(message.chatId, key);
      return { handled: true, reply: `Conversation key for this chat is now \`${key}\`.` };
    }

    case "thread": {
      if (!owner) return { handled: true, reply: "Only the bot owner can change thread mode." };
      const enabled = (args[0] ?? "").toLowerCase() !== "off";
      store.setThreadMode(message.chatId, enabled);
      return {
        handled: true,
        reply: enabled
          ? "This chat now answers in a thread off the triggering message."
          : "This chat answers directly again.",
      };
    }

    default:
      return { handled: true, reply: `Unknown command \`${command}\`. Try \`!help\`.`.slice(0, 2_000) };
  }
}

/** True for a message that starts a bot command. */
export function isCommand(message: BotMessage, prefix = DEFAULT_COMMAND_PREFIX): boolean {
  return message.text.trim().startsWith(prefix);
}

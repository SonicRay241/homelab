import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface Allowlist {
  /** Platform user ids allowed in every chat. */
  global: string[];
  /** Platform user ids allowed only in a specific group (Discord guild id). */
  groups: Record<string, string[]>;
}

export interface ChatState {
  /** Conversation key this chat's turns belong to; defaults to the chat id. */
  conversationKey: string;
}

export interface BotStateData {
  /** Platform user id -> pi-assistant user id. */
  links: Record<string, string>;
  allow: Allowlist;
  chats: Record<string, ChatState>;
  /** Last response id per conversation key, used for continuity across turns. */
  conversations: Record<string, string>;
}

function emptyState(): BotStateData {
  return { links: {}, allow: { global: [], groups: {} }, chats: {}, conversations: {} };
}

function normalize(raw: unknown): BotStateData {
  const state = emptyState();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return state;
  const record = raw as Record<string, unknown>;
  if (record.links && typeof record.links === "object" && !Array.isArray(record.links)) {
    for (const [key, value] of Object.entries(record.links)) {
      if (typeof value === "string" && value.trim()) state.links[key] = value.trim();
    }
  }
  const allow = record.allow;
  if (allow && typeof allow === "object" && !Array.isArray(allow)) {
    const a = allow as Record<string, unknown>;
    if (Array.isArray(a.global)) state.allow.global = a.global.filter((v): v is string => typeof v === "string");
    if (a.groups && typeof a.groups === "object" && !Array.isArray(a.groups)) {
      for (const [group, users] of Object.entries(a.groups)) {
        if (!Array.isArray(users)) continue;
        state.allow.groups[group] = users.filter((v): v is string => typeof v === "string");
      }
    }
  }
  if (record.chats && typeof record.chats === "object" && !Array.isArray(record.chats)) {
    for (const [chatId, value] of Object.entries(record.chats)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const chat = value as Record<string, unknown>;
      state.chats[chatId] = {
        conversationKey: typeof chat.conversationKey === "string" && chat.conversationKey ? chat.conversationKey : chatId,
      };
      // Legacy shape stored the chain on the chat itself.
      if (typeof chat.lastResponseId === "string" && chat.lastResponseId) {
        state.conversations[state.chats[chatId]!.conversationKey] = chat.lastResponseId;
      }
    }
  }
  if (record.conversations && typeof record.conversations === "object" && !Array.isArray(record.conversations)) {
    for (const [key, value] of Object.entries(record.conversations)) {
      if (typeof value === "string" && value) state.conversations[key] = value;
    }
  }
  return state;
}

/**
 * Persistent bot state: platform-user -> pi-user links, allowlists (global or
 * per guild), and per-chat conversation state. Stored as one JSON file so the
 * bot survives restarts without a database.
 */
export class BotStateStore {
  private state: BotStateData;

  constructor(readonly file: string) {
    this.state = existsSync(file) ? normalize(JSON.parse(readFileSync(file, "utf8"))) : emptyState();
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(this.state, null, 2), "utf8");
  }

  snapshot(): BotStateData {
    return this.state;
  }

  // -- links ---------------------------------------------------------------

  link(platformUserId: string, piUserId: string): void {
    this.state.links[platformUserId] = piUserId;
    this.save();
  }

  unlink(platformUserId: string): boolean {
    if (!(platformUserId in this.state.links)) return false;
    delete this.state.links[platformUserId];
    this.save();
    return true;
  }

  linkedUser(platformUserId: string): string | undefined {
    return this.state.links[platformUserId];
  }

  // -- allowlist -----------------------------------------------------------

  private allowlistEmpty(): boolean {
    return (
      this.state.allow.global.length === 0 &&
      Object.values(this.state.allow.groups).every((users) => users.length === 0)
    );
  }

  /**
   * An empty allowlist allows everyone. Otherwise a platform user must be in
   * the global list or in the list for the message's guild.
   */
  isAllowed(platformUserId: string, guildId?: string): boolean {
    if (this.allowlistEmpty()) return true;
    if (this.state.allow.global.includes(platformUserId)) return true;
    return guildId ? (this.state.allow.groups[guildId] ?? []).includes(platformUserId) : false;
  }

  allowUser(platformUserId: string, guildId?: string): void {
    if (guildId) {
      const users = this.state.allow.groups[guildId] ?? [];
      if (!users.includes(platformUserId)) users.push(platformUserId);
      this.state.allow.groups[guildId] = users;
    } else if (!this.state.allow.global.includes(platformUserId)) {
      this.state.allow.global.push(platformUserId);
    }
    this.save();
  }

  denyUser(platformUserId: string, guildId?: string): boolean {
    if (guildId) {
      const users = this.state.allow.groups[guildId] ?? [];
      const next = users.filter((user) => user !== platformUserId);
      if (next.length === users.length) return false;
      if (next.length) this.state.allow.groups[guildId] = next;
      else delete this.state.allow.groups[guildId];
      this.save();
      return true;
    }
    const next = this.state.allow.global.filter((user) => user !== platformUserId);
    if (next.length === this.state.allow.global.length) return false;
    this.state.allow.global = next;
    this.save();
    return true;
  }

  // -- per-chat conversation state ----------------------------------------

  chat(chatId: string): ChatState {
    return this.state.chats[chatId] ?? { conversationKey: chatId };
  }

  setConversationKey(chatId: string, conversationKey: string): void {
    const previousKey = this.chat(chatId).conversationKey;
    this.state.chats[chatId] = { conversationKey };
    // Joining a key adopts the chain this chat already had, so a shared key
    // carries context across chats instead of starting from nothing.
    if (previousKey !== conversationKey) {
      const chain = this.lastResponse(previousKey);
      if (chain && !this.state.conversations[conversationKey]) {
        this.state.conversations[conversationKey] = chain;
      }
    }
    this.save();
  }

  /** Last response id of a conversation key, used to continue its chain. */
  lastResponse(conversationKey: string): string | null {
    return this.state.conversations[conversationKey] ?? null;
  }

  setLastResponse(conversationKey: string, responseId: string | null): void {
    if (responseId) this.state.conversations[conversationKey] = responseId;
    else delete this.state.conversations[conversationKey];
    this.save();
  }
}

/** A message in a chat, normalized across bot platforms. */
export interface BotMessage {
  /** Platform message id (Discord snowflake, etc.). */
  id: string;
  chatId: string;
  authorId: string;
  authorName: string;
  text: string;
  /** Platform timestamp in epoch ms. */
  timestamp: number;
  /** True when the message was sent by the bot itself. */
  fromBot?: boolean;
  /** Guild / server id when the chat belongs to a group; absent for direct messages. */
  guildId?: string;
  /** Direct one-to-one chat; every message is addressed to the bot. */
  isDm?: boolean;
  /** Group direct message (several humans, no guild); only mentions address the bot. */
  isGroupDm?: boolean;
  /** Platform signal that this message addressed the bot (mention, slash command, ...). */
  mentionsBot?: boolean;
  /** Id of the message this one replies to / quotes, when the platform supports replies. */
  replyToMessageId?: string;
  /** Files attached to an incoming message (images get stored in the agent workspace). */
  attachments?: BotAttachment[];
}

/** One file attached to a message. */
export interface BotAttachment {
  filename: string;
  /** MIME type for incoming attachments (e.g. a Discord upload's content_type). */
  mimeType?: string;
  /** UTF-8 text content. */
  text?: string;
  /** Base64-encoded binary content. */
  base64?: string;
  /** Remote URL the adapter fetches and uploads. */
  url?: string;
}

/** Outgoing text (and optional files) for a chat. */
export interface BotSend {
  text: string;
  /** Reply to this message id when the platform supports it (thread/reply). */
  replyTo?: string;
  attachments?: BotAttachment[];
}

/**
 * Platform binding. The shared bot core only talks to this interface; a new
 * platform (telegram, imessage, ...) is one adapter implementing it.
 *
 * `onMessage` callbacks are invoked for every incoming message that is not from
 * a bot and not empty. `send` delivers text to a chat and returns the new
 * message id when the platform exposes one.
 */
export interface BotAdapter {
  readonly mode: string;
  /** Longest single message the platform accepts (Discord 2000); longer text is sharded. */
  readonly maxMessageLength?: number;
  start(onMessage: (message: BotMessage) => void): Promise<void>;
  stop(): Promise<void>;
  send(chatId: string, message: BotSend): Promise<string | null>;
  /** Previous messages in a chat, oldest first. `limit` capped by platform. */
  history(chatId: string, limit: number): Promise<BotMessage[]>;
  /** Optional single-message lookup, used to resolve a replied-to message that is not in history. */
  message?(chatId: string, messageId: string): Promise<BotMessage | null>;
  /** Optional message edit; returns false when unsupported. */
  edit?(chatId: string, messageId: string, text: string): Promise<boolean>;
  /** Optional reaction on a message: add `emoji` (unicode) or remove it when `remove` is true. */
  react?(chatId: string, messageId: string, emoji: string, remove?: boolean): Promise<boolean>;
  /** Optional "typing…" indicator in a chat; the platform expires it on its own. */
  typing?(chatId: string): Promise<boolean>;
  /** Optional thread creation off `messageId`; returns the new chat/thread id. */
  createThread?(chatId: string, name: string, messageId: string): Promise<string | null>;
}

/** Status reactions the bot shows on a message it has read. */
export const REACTION_READ = "👀";
export const REACTION_FAILED = "❌";

/** What one upstream agent turn asked the bot to do. */
export type BotDecision =
  | { action: "reply"; text: string }
  | { action: "continue"; note?: string }
  | { action: "wrapup"; note?: string }
  | { action: "ignore" };

export interface BotConfig {
  mode: string;
  token: string;
  agent: string;
  apiUrl: string;
  apiKey: string;
  /** History window the agent sees for context; also replayed to the model. */
  historyLimit: number;
  /** Platform user id allowed to run admin commands; empty disables them. */
  ownerId: string;
  /** Command prefix for admin commands (default "!"). */
  commandPrefix: string;
  /** Hours of per-channel conversation used as the main context window. */
  contextHours: number;
  /** Agent workspace for the bot's pi user; images are stored here for look-around. */
  workspaceRoot: string;
  /** How many messages a chat may queue while a turn runs before the oldest is dropped. */
  maxQueueDepth?: number;
  /** JSON file holding links, allowlists and per-chat conversation state. */
  stateFile: string;
  /** Agent directory; `<agentDir>/bot.yaml` is re-read per message for hot knobs. */
  agentDir: string;
}

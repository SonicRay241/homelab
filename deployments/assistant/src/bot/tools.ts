import type { AgentTool } from "@mariozechner/pi-agent-core";
import { StringEnum, Type, type Static } from "@mariozechner/pi-ai";
import { storeMessageFiles, storeMessageImages } from "./images.ts";
import type { BotAdapter, BotMessage, BotSend } from "./types.ts";

/**
 * Tools the upstream agent sees for the bot instance. They are registered as
 * client tools on the main API, so the upstream loop executes them inline:
 * the bot tool route in index.ts dispatches by name to this handler.
 * Every name is prefixed `bot_` so the agent can tell bot tools apart.
 */
export const BOT_TOOL_PREFIX = "bot_";

function result(value: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], details: {} };
}

function clip(
  message: BotMessage,
  imagePaths: string[] = [],
  filePaths: { path: string; filename: string }[] = [],
): Record<string, unknown> {
  return {
    id: message.id,
    author_id: message.authorId,
    author_name: message.authorName,
    text: message.text,
    timestamp: message.timestamp,
    from_bot: message.fromBot === true,
    ...(imagePaths.length ? { image_paths: imagePaths } : {}),
    ...(filePaths.length ? { file_paths: filePaths.map((file) => file.path) } : {}),
  };
}

/** Character budget for the channel transcript handed to the agent each turn. */
export const MAX_CHANNEL_CONTEXT_CHARS = 8_000;

/**
 * Compact chat transcript handed to the agent as context, not as tool output.
 * Oldest lines are dropped first once the budget is spent: the newest messages
 * are the ones a reply is most likely about. The last line is always kept,
 * clipped if it alone exceeds the budget, so a turn never gets an empty window.
 */
export function describeChat(messages: BotMessage[], budgetChars = MAX_CHANNEL_CONTEXT_CHARS): string {
  if (!messages.length) return "(no previous messages in this chat)";
  const lines = messages.map((message) => `${message.authorName}: ${message.text}`);
  const kept: string[] = [];
  let used = 0;
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]!;
    // +1 for the newline joining this line to the ones already kept.
    if (used + line.length + 1 > budgetChars) {
      if (!kept.length) kept.push(line.slice(-budgetChars));
      break;
    }
    kept.push(line);
    used += line.length + 1;
  }
  kept.reverse();
  const omitted = lines.length - kept.length;
  const prefix = omitted > 0 ? `(${omitted} earlier message(s) omitted)\n` : "";
  return `${prefix}${kept.join("\n")}`;
}

const BotHistoryParams = Type.Object({
  chat_id: Type.String({ description: "Chat/channel id" }),
  limit: Type.Optional(Type.Number({ description: "How many recent messages to fetch (default 20, max 100)" })),
});

const BotSendParams = Type.Object({
  chat_id: Type.String({ description: "Chat/channel id to send to" }),
  text: Type.String({ description: "Message text" }),
  reply_to: Type.Optional(Type.String({ description: "Reply to this message id when supported" })),
  attachments: Type.Optional(
    Type.Array(
      Type.Object({
        filename: Type.String({ description: "File name including extension" }),
        text: Type.Optional(Type.String({ description: "UTF-8 text content" })),
        base64: Type.Optional(Type.String({ description: "Base64-encoded binary content" })),
        url: Type.Optional(Type.String({ description: "Remote URL to fetch and attach" })),
      }),
      { description: "Optional files to attach to the message" },
    ),
  ),
});

const BotEditParams = Type.Object({
  chat_id: Type.String({ description: "Chat/channel id" }),
  message_id: Type.String({ description: "Message id to edit" }),
  text: Type.String({ description: "New message text" }),
});

const BotDecisionParams = Type.Object({
  action: StringEnum(["reply", "continue", "wrapup", "ignore"] as const, {
    description:
      "reply: send `text`; continue: keep working, optionally leave a short `note`; " +
      "wrapup: you are about to send the final answer, so the chat shows a typing indicator until it lands, " +
      "optionally with a short `note`; ignore: do nothing",
  }),
  text: Type.Optional(Type.String({ description: "Reply text when action=reply" })),
  note: Type.Optional(Type.String({ description: "Short progress note when action=continue or wrapup" })),
});

type BotHistoryParams = Static<typeof BotHistoryParams>;
type BotSendParams = Static<typeof BotSendParams>;
type BotEditParams = Static<typeof BotEditParams>;
type BotDecisionParams = Static<typeof BotDecisionParams>;

/**
 * Builds the `bot_*` tools for one bot instance. `send` is shared with the
 * runner so a decision tool executes the real delivery exactly once.
 */
export function botTools(options: {
  adapter: BotAdapter;
  send: (chatId: string, message: BotSend) => Promise<string | null>;
  /** Read per call so a hot-reloaded knob takes effect without rebuilding the tools. */
  maxHistory: () => number;
  /** Agent workspace where images from messages are stored for the agent to read; per chat. */
  workspaceRoot: (chatId: string) => string;
}): AgentTool[] {
  const history: AgentTool<typeof BotHistoryParams> = {
    name: "bot_history",
    label: "Bot History",
    description:
      "Read the previous n messages of a chat for context. Returns oldest-first messages with authors, ids, " +
      "and workspace paths for messages that carried images or files (read them with the read tool). " +
      "Use it before replying when you need context that is not in the prompt.",
    parameters: BotHistoryParams,
    execute: async (_toolCallId, params) => {
      const maxHistory = options.maxHistory();
      const limit = Math.max(1, Math.min(maxHistory, Math.floor(params.limit ?? maxHistory)));
      const messages = await options.adapter.history(params.chat_id, limit);
      const clipped: Record<string, unknown>[] = [];
      for (const message of messages) {
        const workspaceRoot = options.workspaceRoot(params.chat_id);
        const images = await storeMessageImages({ message, workspaceRoot }).catch(() => []);
        const files = await storeMessageFiles({ message, workspaceRoot }).catch(() => []);
        clipped.push(clip(message, images.map((image) => image.path), files));
      }
      return result({ success: true, chat_id: params.chat_id, messages: clipped });
    },
  };

  const sendTool: AgentTool<typeof BotSendParams> = {
    name: "bot_send",
    label: "Bot Send",
    description:
      "Send a message to a chat as the bot, optionally with file attachments. Returns the platform message id when available.",
    parameters: BotSendParams,
    execute: async (_toolCallId, params) => {
      const attachments = (params.attachments ?? []).filter(
        (attachment) => attachment.text !== undefined || attachment.base64 !== undefined || attachment.url !== undefined,
      );
      const id = await options.send(params.chat_id, {
        text: params.text,
        replyTo: params.reply_to,
        ...(attachments.length ? { attachments } : {}),
      });
      return result({
        success: true,
        chat_id: params.chat_id,
        message_id: id,
        attachments: attachments.length,
      });
    },
  };

  const editTool: AgentTool<typeof BotEditParams> = {
    name: "bot_edit",
    label: "Bot Edit",
    description: "Edit a message the bot previously sent (used for progress updates).",
    parameters: BotEditParams,
    execute: async (_toolCallId, params) => {
      if (!options.adapter.edit) return result({ success: false, error: "this adapter does not support editing" });
      const ok = await options.adapter.edit(params.chat_id, params.message_id, params.text);
      return result({ success: ok, chat_id: params.chat_id, message_id: params.message_id });
    },
  };

  const decide: AgentTool<typeof BotDecisionParams> = {
    name: "bot_decide",
    label: "Bot Decide",
    description:
      "Decide what the bot does with the message that triggered this turn. " +
      "reply: answer the original text; continue: keep working on the task first and optionally post a short progress note; " +
      "wrapup: you are finishing now, so the chat shows a typing indicator until the final reply lands; ignore: do nothing.",
    parameters: BotDecisionParams,
    execute: async () => result({ success: true }),
  };

  return [history, sendTool, editTool, decide];
}

/** Response-API function tool descriptors advertised to the main agent. */
export function botToolDescriptors(tools: AgentTool[]): { type: "function"; function: Record<string, unknown> }[] {
  return tools.map((tool) => ({
    type: "function" as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters as unknown as Record<string, unknown>,
    },
  }));
}

/** Dispatches a client tool call by name against the bot's tools. */
export async function executeBotTool(
  tools: AgentTool[],
  name: string,
  args: Record<string, unknown>,
): Promise<{ content: { type: "text"; text: string }[]; details: Record<string, unknown> } | null> {
  const tool = tools.find((entry) => entry.name === name);
  if (!tool) return null;
  return (await tool.execute(`bot_${Date.now()}`, args as never)) as {
    content: { type: "text"; text: string }[];
    details: Record<string, unknown>;
  };
}

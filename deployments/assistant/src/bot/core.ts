import type { AgentTool } from "@mariozechner/pi-agent-core";
import { BOT_USER_HEADER } from "../auth/users.ts";
import { isRecord } from "../guards.ts";
import { handleAdminCommand, isCommand } from "./admin.ts";
import { loadBotKnobs } from "./config.ts";
import { storeMessageFiles, storeMessageImages, workspaceForLinkedUser } from "./images.ts";
import { BotStateStore } from "./store.ts";
import { botToolDescriptors, botTools, describeChat, executeBotTool } from "./tools.ts";
import { REACTION_FAILED, REACTION_READ } from "./types.ts";
import type { BotAdapter, BotConfig, BotMessage, BotSend } from "./types.ts";

const MAX_REPLY_CHARS = 2_000;
const MAX_PROGRESS_CHARS = 280;
const MAX_ROUNDS = 16;
/** Remember this many handled message ids per chat for replay suppression. */
const MAX_HANDLED_IDS_PER_CHAT = 200;
/** Messages one chat may queue behind an active turn; the oldest are dropped past this. */
const MAX_QUEUE_DEPTH = 20;
/** How long a finished turn waits for follow-up messages before merging them into one prompt. */
const QUEUE_DEBOUNCE_MS = 1_500;
/** Discord's typing indicator expires after ~10s, so it is renewed just under that. */
const TYPING_RENEW_MS = 8_000;

/**
 * True when a message should be handled by this bot at all: a one-to-one DM is
 * always addressed, everything else (guild channel, group DM) needs a mention.
 */
function addressedToBot(message: BotMessage): boolean {
  if (message.mentionsBot === true) return true;
  return message.isDm === true && message.isGroupDm !== true;
}

function botInstructions(mode: string, chatId: string, conversationKey: string): string {
  return `You are answering inside a chat bot (${mode}), not a CLI.
Only your text replies and \`bot_\` tool calls are visible to the chat: tool calls, reasoning, and traces are stripped.
Decide with \`bot_decide\` what to do with the triggering message:
- reply: answer the original text now, with \`text\`;
- continue: keep working on the task first (the turn continues), optionally leave a short \`note\` shown as a progress update;
- wrapup: you have everything you need and are writing the final answer now; the chat shows a typing indicator until it lands;
- ignore: do nothing.
Use \`bot_history\` with chat_id ${chatId} when you need older messages from this chat for context, and \`bot_send\` only to post somewhere else.
This chat's conversation key is ${conversationKey}; turns in it are grouped by that key.
Context is per channel: never mix another channel's history unless you fetch it explicitly with \`bot_history\`.`;
}

/** Formats one message line for the channel transcript. */
function transcriptLine(message: BotMessage): string {
  const stamp = new Date(message.timestamp).toISOString();
  return `[${stamp}] ${message.authorName} (${message.authorId}): ${message.text}`;
}

/** Human-readable duration for the context window, e.g. 24h. */
function hoursLabel(hours: number): string {
  return `${hours}h`;
}

function clipText(text: string, limit: number): string {
  const chars = Array.from(text);
  return chars.length > limit ? `${chars.slice(0, limit).join("")}…` : text;
}

/** Splits an over-long token on code points so one giant word still makes progress. */
function splitLongWord(word: string, limit: number): string[] {
  const chars = Array.from(word);
  const parts: string[] = [];
  for (let start = 0; start < chars.length; start += limit) {
    parts.push(chars.slice(start, start + limit).join(""));
  }
  return parts;
}

/**
 * Splits text into platform-sized shards on word boundaries, so a shard never
 * cuts mid-word. Words joined by newlines keep their line breaks; a single
 * word longer than the limit is only then split on code points. Returns
 * untouched text when it already fits.
 */
export function shardText(text: string, limit: number): string[] {
  if (limit <= 0) return [text];
  const length = Array.from(text).length;
  if (length <= limit) return [text];

  const shards: string[] = [];
  let current = "";
  const flush = (): void => {
    if (current) shards.push(current);
    current = "";
  };
  // Split on whitespace runs, keeping enough structure to rebuild lines.
  const tokens = text.split(/(\s+)/).filter((token) => token.length > 0);
  for (const token of tokens) {
    if (/^\s+$/.test(token)) {
      // Whitespace attaches to the current shard (newlines are preserved).
      if (Array.from(current + token).length <= limit) current += token;
      else flush();
      continue;
    }
    const candidate = current + token;
    if (Array.from(candidate).length <= limit) {
      current = candidate;
      continue;
    }
    flush();
    if (Array.from(token).length <= limit) {
      current = token;
      continue;
    }
    // A single word longer than the limit: code-point split, keeping the last part open.
    const parts = splitLongWord(token, limit);
    for (const part of parts.slice(0, -1)) shards.push(part);
    current = parts[parts.length - 1] ?? "";
  }
  flush();
  return shards.map((shard) => shard.replace(/\s+$/, "")).filter((shard) => shard.length > 0);
}

interface ActiveTurn {
  turn: number;
  /** Progress message id posted/edited for this turn, if any. */
  progressId: string | null;
  /** Same-chat messages received while this turn is running. */
  steering: BotMessage[];
  aborted: boolean;
  /** Typing indicator timer, started once the agent signals it is wrapping up. */
  typing?: Timer;
}

/** Per-channel hybrid context: a time window as the main conversation plus recent lines. */
export interface ChannelContext {
  window: BotMessage[];
  recent: BotMessage[];
}

/** Splits channel history into the time window and the last `recentCount` messages. */
export function splitContext(
  messages: BotMessage[],
  now: number,
  contextHours: number,
  recentCount: number,
): ChannelContext {
  const cutoff = now - contextHours * 3_600_000;
  const window = messages.filter((message) => message.timestamp >= cutoff);
  const recent = messages.slice(-Math.max(0, recentCount));
  return { window, recent };
}

/**
 * Extra context block injected into the user's latest prompt; may be irrelevant.
 * Callers pass only messages the window did not already carry, so the same line
 * is never sent twice.
 */
export function recentContextNote(recent: BotMessage[]): string {
  if (!recent.length) return "";
  return (
    `[extra context] Last ${recent.length} messages in this channel (most recent last). ` +
    `This context may or may not be relevant to the current prompt:\n${recent.map(transcriptLine).join("\n")}`
  );
}

export interface BotRuntime {
  readonly config: BotConfig;
  readonly adapter: BotAdapter;
  readonly store: BotStateStore;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Tools handed to the upstream agent through the API, prefixed `bot_`. */
  tools: AgentTool[];
}

interface ToolCallItem {
  callId: string;
  name: string;
  args: Record<string, unknown>;
}

/**
 * Shared binding between a chat platform (discord, telegram, ...) and the main
 * pi-assistant API. The bot is a thin client: it turns inbound chat messages
 * into `/v1/responses` requests and executes the `bot_*` client tools the
 * upstream agent calls. Mentions (or DMs) address the bot; same-chat messages
 * during an active turn steer that turn instead of starting a second one.
 */
export interface BotRuntimeOptions {
  /** Directory hash for a pi user id, e.g. from the same Infisical key registry as the API. */
  directoryHash?: (userId: string) => string | null;
}

export function createBotRuntime(config: BotConfig, adapter: BotAdapter, options: BotRuntimeOptions = {}): BotRuntime {
  const active = new Map<string, ActiveTurn>();
  const queue = new Map<string, BotMessage[]>();
  const drainTimers = new Map<string, Timer>();
  const store = new BotStateStore(config.stateFile);
  let turnCounter = 0;
  // Boot values from the env; bot.yaml overrides them per message without a restart.
  let knobs = {
    historyLimit: config.historyLimit,
    contextHours: config.contextHours,
    commandPrefix: config.commandPrefix,
  };
  const refreshKnobs = (): void => {
    knobs = loadBotKnobs(config.agentDir, knobs);
  };
  /** Handled message ids per chat, so a gateway replay cannot run one message twice. */
  const handledIds = new Map<string, Set<string>>();
  const seen = (chatId: string, messageId: string): boolean => {
    const ids = handledIds.get(chatId) ?? new Set<string>();
    handledIds.set(chatId, ids);
    if (ids.has(messageId)) return true;
    ids.add(messageId);
    // Insertion order = arrival order: the oldest id is the first one iterated.
    if (ids.size > MAX_HANDLED_IDS_PER_CHAT) {
      const oldest = ids.values().next().value;
      if (oldest !== undefined) ids.delete(oldest);
    }
    return false;
  };

  /**
   * Posts a message, sharding text that exceeds the platform's limit into
   * sequential sends (each waits for the previous). Returns the first message
   * id, or the only id when there was a single shard. Attachments ride with
   * the last shard; only the first shard is a reply.
   */
  const send = async (chatId: string, message: BotSend): Promise<string | null> => {
    const limit = Math.max(1, adapter.maxMessageLength ?? MAX_REPLY_CHARS);
    const shards = shardText(message.text, limit);
    let firstId: string | null = null;
    for (const [index, shard] of shards.entries()) {
      const last = index === shards.length - 1;
      const id = await adapter.send(chatId, {
        text: shard,
        ...(index === 0 && message.replyTo ? { replyTo: message.replyTo } : {}),
        ...(last && message.attachments ? { attachments: message.attachments } : {}),
      });
      if (index === 0) firstId = id;
    }
    return firstId;
  };

  // Workspace currently in effect per chat, so bot_history stores images where
  // the running agent's read tool can see them (the linked user's workspace).
  const activeWorkspaces = new Map<string, string>();
  const tools = botTools({
    adapter,
    send,
    maxHistory: () => knobs.historyLimit,
    workspaceRoot: (chatId) => activeWorkspaces.get(chatId) ?? config.workspaceRoot,
  });

  /**
   * Starts renewing the chat's typing indicator until the turn ends. Called only
   * once the agent signals wrap-up, so the indicator means "answer incoming"
   * instead of "still chewing".
   */
  const startTyping = (turn: ActiveTurn, chatId: string): void => {
    if (turn.typing || !adapter.typing) return;
    const ping = (): void => {
      void adapter.typing!(chatId).catch(() => false);
    };
    ping();
    turn.typing = setInterval(ping, TYPING_RENEW_MS);
    turn.typing.unref?.();
  };

  const postProgress = async (turn: ActiveTurn, chatId: string, note: string): Promise<void> => {
    const text = clipText(note, MAX_PROGRESS_CHARS);
    if (turn.progressId && adapter.edit) {
      const edited = await adapter.edit(chatId, turn.progressId, text).catch(() => false);
      if (edited) return;
    }
    const id = await send(chatId, { text }).catch(() => null);
    if (id) turn.progressId = id;
  };

  /** Executes the `bot_*` client tools a response asked for and returns their outputs. */
  const runToolCalls = async (
    calls: ToolCallItem[],
    turn: ActiveTurn,
    chatId: string,
    replyTo: string,
  ): Promise<{ outputs: Record<string, unknown>[]; finished: boolean; replied: boolean }> => {
    const outputs: Record<string, unknown>[] = [];
    let finished = false;
    let replied = false;
    for (const call of calls) {
      if (call.name === "bot_decide") {
        const action = call.args.action;
        if (action === "reply" && typeof call.args.text === "string" && call.args.text.trim()) {
          await send(chatId, {
            text: call.args.text,
            replyTo,
            ...(Array.isArray(call.args.attachments) ? { attachments: call.args.attachments } : {}),
          }).catch((error: unknown) => {
            console.error(`[bot:${config.mode}] reply delivery failed for chat ${chatId}: ${String(error)}`);
            return null;
          });
          replied = true;
          finished = true;
        } else if (action === "continue") {
          const note = typeof call.args.note === "string" ? call.args.note.trim() : "";
          if (note) await postProgress(turn, chatId, note).catch(() => undefined);
        } else if (action === "wrapup") {
          const note = typeof call.args.note === "string" ? call.args.note.trim() : "";
          if (note) await postProgress(turn, chatId, note).catch(() => undefined);
          startTyping(turn, chatId);
        } else if (action === "ignore") {
          finished = true;
        }
        outputs.push({ type: "function_call_output", call_id: call.callId, output: JSON.stringify({ success: true }) });
        continue;
      }
      const output = (await executeBotTool(tools, call.name, call.args).catch(() => null)) ?? {
        content: [{ type: "text", text: JSON.stringify({ success: false, error: "unknown bot tool" }) }],
      };
      const text = output.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n");
      outputs.push({ type: "function_call_output", call_id: call.callId, output: text });
    }
    return { outputs, finished, replied };
  };

  const parseResponse = (data: unknown): { text: string; calls: ToolCallItem[] } => {
    let text = "";
    const calls: ToolCallItem[] = [];
    if (!isRecord(data)) return { text, calls };
    for (const item of Array.isArray(data.output) ? data.output : []) {
      if (!isRecord(item)) continue;
      if (item.type === "message" && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (isRecord(part) && part.type === "output_text" && typeof part.text === "string") text += part.text;
        }
      } else if (item.type === "function_call" && typeof item.name === "string" && item.name.startsWith("bot_")) {
        let args: Record<string, unknown> = {};
        try {
          const parsed: unknown = JSON.parse(typeof item.arguments === "string" ? item.arguments || "{}" : "{}");
          if (isRecord(parsed)) args = parsed;
        } catch {
          args = {};
        }
        calls.push({ callId: String(item.call_id ?? item.id ?? ""), name: item.name, args });
      }
    }
    return { text, calls };
  };

  /** Errors thrown before a turn's own try block must not vanish as unhandled rejections. */
  const startTurn = (message: BotMessage, merged: BotMessage[] = []): void => {
    void runTurn(message, merged).catch((error: unknown) => {
      console.error(`[bot:${config.mode}] turn crashed before reaching the agent: ${String(error)}`);
    });
  };

  /**
   * Drains queued messages for a chat once the burst settles, so messages that
   * arrived during the previous turn become one prompt with one reply instead
   * of one turn each. The newest message is the trigger (its id carries the
   * reaction and reply link); the earlier ones are attached to its prompt.
   */
  const scheduleDrain = (chatId: string): void => {
    if (!queue.get(chatId)?.length) {
      queue.delete(chatId);
      return;
    }
    const timer = setTimeout(() => {
      drainTimers.delete(chatId);
      const pending = queue.get(chatId) ?? [];
      queue.delete(chatId);
      if (!pending.length) return;
      const trigger = pending[pending.length - 1]!;
      void startTurn(trigger, pending.slice(0, -1));
    }, QUEUE_DEBOUNCE_MS);
    timer.unref?.();
    drainTimers.set(chatId, timer);
  };

  /** Runs one queued message as a bot turn against the main API. */
  const runTurn = async (message: BotMessage, merged: BotMessage[] = []): Promise<void> => {
    // chatId stays the origin channel: steering, queueing and reactions are keyed
    // on it. In thread mode the answer itself goes to a fresh thread off the
    // trigger, so the conversation stays out of the main channel.
    const chatId = message.chatId;
    let answerChatId = chatId;
    if (store.chat(chatId).thread && adapter.createThread) {
      const threadId = await adapter
        .createThread(chatId, `bot: ${message.text}`.slice(0, 100) || "bot thread", message.id)
        .catch(() => null);
      if (threadId) answerChatId = threadId;
    }
    // The thread is its own conversation key, so it gets its own context chain
    // instead of extending the channel's. Without a thread answerChatId === chatId.
    const chatState = store.chat(answerChatId);
    // Unmapped whitelisted users run as a temp chat: no persisted chain.
    const linkedUser = store.linkedUser(message.authorId);
    const mapped = linkedUser !== undefined;
    const history = await adapter.history(chatId, 100).catch(() => [] as BotMessage[]);
    // Exclude the triggering message; it is the user prompt itself.
    const previous = history.filter((entry) => entry.id !== message.id);
    const context = splitContext(previous, Date.now(), knobs.contextHours, knobs.historyLimit);
    const turn: ActiveTurn = { turn: ++turnCounter, progressId: null, steering: [], aborted: false };
    active.set(chatId, turn);
    console.log(
      `[bot:${config.mode}] turn start chat=${chatId} author=${message.authorId} mapped=${mapped} ` +
        `identity=${linkedUser ?? "none"} key=${chatState.conversationKey}`,
    );

    // Status reaction: 👀 while the turn runs, swapped for ❌ on failure and
    // cleared on success (the reply itself is the signal).
    const react = (emoji: string, remove = false): Promise<boolean> =>
      adapter.react ? adapter.react(chatId, message.id, emoji, remove).catch(() => false) : Promise.resolve(false);
    const reacting = Boolean(adapter.react);
    if (reacting) await react(REACTION_READ);
    let failed = false;

    // The message being replied to (when the platform supports replies) is extra
    // context: look in the fetched history first, then ask the adapter directly.
    const replyTargetId = message.replyToMessageId;
    const replyTarget = replyTargetId
      ? (previous.find((entry) => entry.id === replyTargetId) ??
        (await adapter.message?.(chatId, replyTargetId).catch(() => null)) ??
        null)
      : null;
    const replyNote = replyTargetId
      ? replyTarget
        ? `\n\n[replied-to message ${replyTarget.id}] ${replyTarget.authorName} (${replyTarget.authorId}) wrote:\n${replyTarget.text || "(no text)"}` +
          ((replyTarget.attachments ?? []).length
            ? `\n(attachments: ${(replyTarget.attachments ?? []).map((a) => a.filename).join(", ")})`
            : "")
        : `\n\n[replied-to message ${replyTargetId}] could not be fetched.`
      : "";

    // Images are compressed into the agent workspace and inlined in the prompt;
    // recent-message images are stored on demand, only the triggering message is inlined.
    const workspaceRoot = workspaceForLinkedUser(
      config.workspaceRoot,
      linkedUser,
      linkedUser ? options.directoryHash?.(linkedUser) : null,
    );
    activeWorkspaces.set(chatId, workspaceRoot);
    const inlineImages = await storeMessageImages({ message, workspaceRoot });
    // Non-image files are saved now, while the platform's signed URL is still valid.
    const storedFiles = await storeMessageFiles({ message, workspaceRoot }).catch(() => []);
    const recentImageCount = context.recent.filter((entry) => (entry.attachments ?? []).length > 0).length;
    const attachedPaths = [
      ...inlineImages.map((image) => image.path),
      ...storedFiles.map((file) => file.path),
    ];
    const workspaceNote = attachedPaths.length
      ? `\n\nAttached files (saved in your workspace for look-around):\n${attachedPaths
          .map((path) => `- ${path}`)
          .join("\n")}`
      : "";

    // Mapped users keep a per-conversation response chain, scoped by the pi user
    // they act as (the API stores responses per user). Unmapped users are a temp
    // chat: no persisted chain at all.
    const actingUser = linkedUser ?? "bot";
    let previousResponseId = mapped
      ? (store.lastResponse(chatState.conversationKey, actingUser) ?? undefined)
      : undefined;
    // The note exists for context the 24h window misses; lines already in the
    // window are sent once, in the window itself.
    const windowIds = new Set(context.window.map((entry) => entry.id));
    const recentNote = recentContextNote(context.recent.filter((entry) => !windowIds.has(entry.id)));
    const promptText =
      `[bot ${config.mode} chat ${chatId} conversation ${chatState.conversationKey}] ` +
      `${message.authorName} (${message.authorId}) wrote:\n${message.text}\n` +
      (merged.length
        ? `\nAlso sent in this chat while you were busy (oldest first), answer them together:\n${merged
            .map((entry) => `${entry.authorName} (${entry.authorId}): ${entry.text}`)
            .join("\n")}\n`
        : "") +
      "\n" +
      `Channel conversation from the last ${hoursLabel(knobs.contextHours)} (oldest first):\n${describeChat(context.window)}` +
      (recentNote ? `\n\n${recentNote}` : "") +
      (recentImageCount ? `\n\n[images] ${recentImageCount} recent message(s) in this channel carry images; fetch them with bot_history to see their file paths.` : "") +
      replyNote +
      workspaceNote;
    const firstInput = [
      {
        role: "user",
        content: inlineImages.length
          ? [
              { type: "input_text", text: promptText },
              ...inlineImages.map((image) => ({
                type: "input_image",
                image_url: `data:${image.mimeType};base64,${image.data}`,
              })),
            ]
          : promptText,
      },
    ];

    let pending: unknown[] = firstInput;
    let replied = false;
    let finished = false;
    let lastText = "";

    try {
      for (let round = 0; round < MAX_ROUNDS && !finished; round++) {
        if (turn.aborted) return;
        const input = [...pending];
        // Same-chat messages that arrived mid-turn steer the next round.
        if (turn.steering.length) {
          const steering = turn.steering
            .splice(0)
            .map((entry) => `${entry.authorName} (${entry.authorId}): ${entry.text}`);
          input.push({
            role: "user",
            content: `[steering] New messages in this chat while you work:\n${steering.join("\n")}`,
          });
        }
        const ask = async (): Promise<Response> => {
          const response = await fetch(`${config.apiUrl}/v1/responses`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${config.apiKey}`,
              "content-type": "application/json",
              ...(linkedUser ? { [BOT_USER_HEADER]: linkedUser } : {}),
            },
            body: JSON.stringify({
              model: config.agent,
              input,
              tools: botToolDescriptors(tools),
              stream: false,
              // Temp chat for unmapped users: nothing is persisted server-side.
              store: mapped,
              instructions: botInstructions(config.mode, answerChatId, chatState.conversationKey),
              ...(previousResponseId ? { previous_response_id: previousResponseId } : {}),
            }),
          });
          // A stored chain can go stale (server database reset, identity change,
          // deleted conversation). Drop it and retry once as a fresh turn.
          if (response.status === 404 && previousResponseId) {
            previousResponseId = undefined;
            store.setLastResponse(chatState.conversationKey, actingUser, null);
            return ask();
          }
          return response;
        };
        const response = await ask();
        if (!response.ok) {
          const body = await response.text().catch(() => "");
          throw new Error(`agent API ${response.status}: ${clipText(body, 300)}`);
        }
        const data: unknown = await response.json();
        if (mapped && isRecord(data) && typeof data.id === "string") {
          previousResponseId = data.id;
          store.setLastResponse(chatState.conversationKey, actingUser, data.id);
        }
        const { text, calls } = parseResponse(data);
        if (text.trim()) lastText = text;
        console.log(
          `[bot:${config.mode}] round=${round} chat=${chatId} calls=${calls.map((c) => c.name).join(",") || "none"} ` +
            `text=${Array.from(text.trim()).length}`,
        );
        if (!calls.length) {
          finished = true;
          break;
        }
        const result = await runToolCalls(calls, turn, answerChatId, message.id);
        replied = replied || result.replied;
        finished = result.finished;
        if (finished) break;
        pending = result.outputs;
      }
      if (!replied && !lastText.trim()) {
        console.warn(`[bot:${config.mode}] turn produced no reply chat=${chatId}`);
      }
      // A plain text answer with no explicit decision still answers the original text.
      if (!replied && lastText.trim()) {
        await send(answerChatId, { text: lastText, replyTo: message.id }).catch((error: unknown) => {
          console.error(`[bot:${config.mode}] reply delivery failed for chat ${answerChatId}: ${String(error)}`);
          return null;
        });
      }
    } catch (error) {
      failed = true;
      if (!turn.aborted) {
        console.error(`[bot:${config.mode}] turn failed for chat ${chatId}: ${String(error)}`);
      }
    } finally {
      clearInterval(turn.typing);
      if (reacting) {
        await react(REACTION_READ, true);
        if (failed && !turn.aborted) await react(REACTION_FAILED);
      }
      active.delete(chatId);
      activeWorkspaces.delete(chatId);
      // Messages that arrived during the turn but were never injected steer the
      // next turn instead of being lost.
      if (turn.steering.length) {
        // Keep steering that never reached the model ahead of newer queued messages,
        // under the same depth cap so a burst cannot outgrow it either way.
        const merged = [...turn.steering, ...(queue.get(chatId) ?? [])];
        const maxDepth = Math.max(1, config.maxQueueDepth ?? MAX_QUEUE_DEPTH);
        queue.set(chatId, merged.slice(-maxDepth));
      }
      scheduleDrain(chatId);
    }
  };

  const onMessage = (message: BotMessage): void => {
    if (message.fromBot || !message.text.trim()) return;
    // A gateway reconnect can replay messages the runtime already handled.
    if (seen(message.chatId, message.id)) return;
    refreshKnobs();

    // Admin commands work wherever the bot is present, independent of mentions.
    if (isCommand(message, knobs.commandPrefix)) {
      const result = handleAdminCommand({ message, config: { ...config, commandPrefix: knobs.commandPrefix }, store });
      if (result.handled) {
        if (result.reply) {
          void send(message.chatId, { text: result.reply, replyTo: message.id }).catch((error: unknown) =>
            console.error(`[bot:${config.mode}] command reply failed for chat ${message.chatId}: ${String(error)}`),
          );
        }
        return;
      }
    }

    // Mentions address the bot anywhere; 1:1 DMs need no mention.
    if (!addressedToBot(message)) return;

    // Allowlist: empty allows everyone; otherwise the sender must be listed.
    if (!store.isAllowed(message.authorId, message.guildId)) return;

    const turn = active.get(message.chatId);
    if (turn) {
      // Same-chat update while a task is ongoing: steer the running turn.
      turn.steering.push(message);
      return;
    }
    const list = queue.get(message.chatId) ?? [];
    list.push(message);
    // A chat that floods the bot while a turn runs must not grow a queue forever.
    const maxDepth = Math.max(1, config.maxQueueDepth ?? MAX_QUEUE_DEPTH);
    while (list.length > maxDepth) {
      const dropped = list.shift();
      console.warn(`[bot:${config.mode}] queue full in chat ${message.chatId}, dropped message ${dropped?.id ?? "?"}`);
    }
    queue.set(message.chatId, list);
    // Shift the starting message out so the turn's cleanup does not run it twice.
    if (list.length === 1) void startTurn(list.shift()!);
  };

  return {
    config,
    adapter,
    store,
    tools,
    start: async () => {
      await adapter.start(onMessage);
    },
    stop: async () => {
      for (const turn of active.values()) turn.aborted = true;
      active.clear();
      for (const timer of drainTimers.values()) clearTimeout(timer);
      drainTimers.clear();
      await adapter.stop();
    },
  };
}

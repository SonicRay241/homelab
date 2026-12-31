import { createHmac, timingSafeEqual } from "node:crypto";
import { completeSimple, type Message, type Model, type Tool } from "@mariozechner/pi-ai";
import type { AssistantConfig } from "./config.ts";
import { estimateInputTokens } from "./tokens.ts";

export const COMPACTION_PREFIX = "[CONTEXT COMPACTION — REFERENCE ONLY]";
// Reasoning models spend part of this budget on thinking; 1200 left no room for text.
const SUMMARY_MAX_TOKENS = 4_000;
const MAX_SUMMARY_INPUT_CHARS = 120_000;
const FALLBACK_SUMMARY_CHARS = 8_000;

export type Summarizer = (transcript: string) => Promise<string>;

/** The persisted part of a compaction: a summary plus how much of the conversation it replaces. */
export interface CompactionState {
  summary: string;
  coveredTurns: number;
}

export interface CompactOptions {
  systemPrompt: string;
  messages: Message[];
  tools: Tool[];
  keepTurns: number;
  thresholdTokens: number;
  autoCompact: boolean;
  /** Standalone compaction: always produce a summary, even when the input is short. */
  force?: boolean;
  /** Latest stored compaction for this conversation, if any. */
  previous?: CompactionState | null;
  summarizer: Summarizer;
}

export interface CompactionEntry extends CompactionState {
  keepTurns: number;
  summarizedMessages: number;
  beforeTokens: number;
  afterTokens: number;
}

export interface CompactionResult {
  messages: Message[];
  /** Set only when this request produced a new compaction worth persisting. */
  entry?: CompactionEntry;
  beforeTokens: number;
  afterTokens: number;
  /** Summary text in `messages` when `compacted` is true. */
  summary?: string;
  /** True when a stored or new summary is part of `messages`. */
  compacted: boolean;
  droppedMessages: number;
  coveredTurns: number;
}

/**
 * Conversation units: a user message plus every assistant/tool message after it,
 * up to the next user message. This keeps tool-call/tool-result pairs together and
 * gives compaction a stable turn boundary even when client tool results are not stored.
 */
export function splitUnits(messages: Message[]): Message[][] {
  const units: Message[][] = [];
  for (const message of messages) {
    const last = units[units.length - 1];
    if (message.role === "user" || !last) units.push([message]);
    else last.push(message);
  }
  return units;
}

export function messageToText(message: Message): string {
  if (message.role === "user") {
    return `User: ${typeof message.content === "string" ? message.content : message.content.map((part) => (part.type === "text" ? part.text : "[image]")).join("\n")}`;
  }
  if (message.role === "toolResult") {
    const output = message.content.map((part) => (part.type === "text" ? part.text : "[image]")).join("\n");
    return `Tool ${message.toolName}${message.isError ? " (error)" : ""}: ${output}`;
  }
  const parts: string[] = [];
  for (const part of message.content) {
    if (part.type === "text") parts.push(part.text);
    else if (part.type === "toolCall") parts.push(`[tool call ${part.name} ${JSON.stringify(part.arguments)}]`);
  }
  return `Assistant: ${parts.join("\n")}`;
}

export function transcriptForSummary(messages: Message[]): string {
  const text = messages.map(messageToText).join("\n\n");
  if (text.length <= MAX_SUMMARY_INPUT_CHARS) return text;
  const head = Math.floor(MAX_SUMMARY_INPUT_CHARS / 4);
  const tail = MAX_SUMMARY_INPUT_CHARS - head;
  return `${text.slice(0, head)}\n\n[...middle truncated...]\n\n${text.slice(-tail)}`;
}

function fallbackSummary(messages: Message[]): string {
  return messages
    .map(messageToText)
    .join("\n")
    .slice(0, FALLBACK_SUMMARY_CHARS);
}

/**
 * The compacted context sits between the system prompt and the verbatim tail.
 * Recovery pointers keep the model from re-asking for facts that are still in
 * the persisted conversation, handoffs, or shared skill documents.
 */
export function compactionMessage(summary: string): Message {
  return {
    role: "user",
    content:
      `${COMPACTION_PREFIX}\n` +
      `Earlier turns were compacted into this handoff summary. Treat it as reference; the recent turns stay verbatim.\n` +
      `To recover details that are not in this summary:\n` +
      `- \`server_session_recent\` lists the user's last conversations (prose only, no tool traffic); \`server_session_search\` searches the persisted history and returns the matched turn with surrounding messages, tolerating typos, and accepts \`conversation_id\` or \`response_id\` to narrow it.\n` +
      `- \`server_handoff_inbox\` / \`server_handoff_read\` load handoffs and post-compaction markdown documents shared between agents or users.\n` +
      `- \`server_skill_search\` / \`server_skill_read\` load shared skill documents, including imported handoffs.\n` +
      `- Archived raw transcript documents live under \`documents/\` in the workspace.\n` +
      `Do not repeat compacted work unless the summary is missing a detail you need.\n\n` +
      summary,
    timestamp: Date.now(),
  };
}

export function compactionTokenThreshold(config: AssistantConfig): number {
  if (config.compactionThreshold <= 0) return 0;
  const window = Math.floor(config.contextWindow * config.compactionThreshold);
  return config.maxInputTokens > 0 ? Math.min(window, config.maxInputTokens) : window;
}

/**
 * Applies the latest stored compaction and, when the context is still over the
 * threshold, folds everything before the verbatim tail into a new cumulative
 * summary. Returns raw messages unchanged when compaction is disabled, under the
 * threshold, or would not shrink the prompt.
 */
export async function compactMessages(options: CompactOptions): Promise<CompactionResult> {
  const units = splitUnits(options.messages);
  const keep = options.force
    ? Math.min(Math.max(0, Math.floor(options.keepTurns)), Math.max(0, units.length - 1))
    : Math.max(1, Math.floor(options.keepTurns));
  const beforeTokens = estimateInputTokens(options.systemPrompt, options.messages, options.tools);

  if (!options.autoCompact) {
    return {
      messages: options.messages,
      beforeTokens,
      afterTokens: beforeTokens,
      compacted: false,
      droppedMessages: 0,
      coveredTurns: 0,
    };
  }

  const previous = options.previous;
  // `coveredTurns` may be 0 after archived turns were pruned from the log: the summary
  // still describes that archived prefix, so it stays ahead of every remaining unit.
  const reusable = !!previous && previous.coveredTurns >= 0 && previous.coveredTurns <= units.length;
  const covered = reusable ? previous.coveredTurns : 0;
  let messages = reusable
    ? [compactionMessage(previous.summary), ...units.slice(covered).flat()]
    : options.messages;
  let coveredTurns = covered;
  let compacted = reusable;
  let summaryText = reusable ? previous.summary : "";
  let afterTokens = estimateInputTokens(options.systemPrompt, messages, options.tools);

  const result = (entry?: CompactionEntry, droppedMessages = 0): CompactionResult => ({
    messages,
    ...(entry ? { entry } : {}),
    beforeTokens,
    afterTokens,
    ...(compacted && summaryText ? { summary: summaryText } : {}),
    compacted,
    droppedMessages,
    coveredTurns,
  });

  if (!options.force && (options.thresholdTokens <= 0 || afterTokens <= options.thresholdTokens)) return result();

  const cutoff = units.length - keep;
  if (cutoff <= coveredTurns) return result();

  const older = units.slice(coveredTurns, cutoff).flat();
  let summary = "";
  try {
    summary = (
      await options.summarizer(
        [
          previous && covered > 0 ? `Previous summary:\n${previous.summary}\n` : "",
          `Newer turns to fold in:\n${transcriptForSummary(older)}`,
        ]
          .filter(Boolean)
          .join("\n\n"),
      )
    ).trim();
  } catch (error) {
    console.error(`[compaction] summarizer failed: ${error instanceof Error ? error.message : String(error)}`);
    summary = "";
  }
  if (!summary) {
    summary = [previous && covered > 0 ? previous.summary : "", fallbackSummary(older)]
      .filter(Boolean)
      .join("\n\n")
      .slice(0, FALLBACK_SUMMARY_CHARS);
  }
  if (!summary) return result();

  const next = [compactionMessage(summary), ...units.slice(cutoff).flat()];
  const nextTokens = estimateInputTokens(options.systemPrompt, next, options.tools);
  if (nextTokens >= afterTokens && !options.force) return result();

  messages = next;
  afterTokens = nextTokens;
  coveredTurns = cutoff;
  compacted = true;
  summaryText = summary;
  return result(
    {
      summary,
      coveredTurns: cutoff,
      keepTurns: keep,
      summarizedMessages: older.length,
      beforeTokens,
      afterTokens,
    },
    older.length,
  );
}

export function createLlmSummarizer(model: Model<"openai-completions">, apiKey: string): Summarizer {
  return async (transcript) => {
    const result = await completeSimple(
      model,
      {
        systemPrompt:
          "You compress conversation context for another assistant. Preserve durable facts, user preferences, " +
          "decisions, constraints, file paths, open tasks, errors, and explicit references to handoffs, skill " +
          "documents, or prior conversations. Drop pleasantries and repetition. Write a compact structured " +
          "summary; do not answer the conversation.",
        messages: [{ role: "user", content: `Summarize these earlier turns:\n\n${transcript}`, timestamp: Date.now() }],
      },
      { apiKey, maxTokens: SUMMARY_MAX_TOKENS, temperature: 0, signal: AbortSignal.timeout(60_000) },
    );
    if (result.stopReason === "error" || result.stopReason === "aborted") {
      throw new Error(result.errorMessage || "summary model failed");
    }
    // A truncated summary is still better than the raw fallback digest.
    const text = result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n").trim();
    if (!text) throw new Error("summary model returned no text");
    return text;
  };
}

/** Opaque compaction item payload. The HMAC keeps clients from rewriting the summary. */
export interface CompactionPayload extends CompactionState {
  id?: string;
  conversationId?: string;
  keepTurns: number;
  createdAt: number;
  beforeTokens: number;
  afterTokens: number;
}

function compactionMac(body: string, secret: string): string {
  return createHmac("sha256", secret).update(body).digest("base64url").slice(0, 22);
}

/** Matches the Responses API compaction item: opaque to clients, replayable by this server. */
export function encodeCompactionItem(payload: CompactionPayload, secret: string): string {
  const body = Buffer.from(JSON.stringify({ v: 1, ...payload }), "utf8").toString("base64url");
  return `${compactionMac(body, secret)}.${body}`;
}

export function decodeCompactionItem(value: string, secret: string): CompactionPayload | undefined {
  const separator = value.indexOf(".");
  if (separator <= 0) return undefined;
  const mac = value.slice(0, separator);
  const body = value.slice(separator + 1);
  const expected = compactionMac(body, secret);
  if (mac.length !== expected.length) return undefined;
  if (!timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object") return undefined;
    const record = parsed as Record<string, unknown>;
    if (typeof record.summary !== "string" || !record.summary) return undefined;
    if (typeof record.coveredTurns !== "number" || typeof record.keepTurns !== "number") return undefined;
    return {
      summary: record.summary,
      coveredTurns: record.coveredTurns,
      keepTurns: record.keepTurns,
      createdAt: typeof record.createdAt === "number" ? record.createdAt : 0,
      beforeTokens: typeof record.beforeTokens === "number" ? record.beforeTokens : 0,
      afterTokens: typeof record.afterTokens === "number" ? record.afterTokens : 0,
      ...(typeof record.id === "string" ? { id: record.id } : {}),
      ...(typeof record.conversationId === "string" ? { conversationId: record.conversationId } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Same backend model by default; an operator can point compaction at a cheaper model. */
export function summarizerModel(
  model: Model<"openai-completions">,
  modelId: string,
): Model<"openai-completions"> {
  return modelId ? { ...model, id: modelId, name: modelId } : model;
}

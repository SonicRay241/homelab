import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Agent, type AgentEvent, type AgentTool } from "@mariozechner/pi-agent-core";
import {
  streamSimpleOpenAICompletions,
  Type,
  type AssistantMessage,
  type Message,
  type Model,
  type ToolCall,
} from "@mariozechner/pi-ai";
import {
  isAgentMcpAllowed,
  isUserMcpAllowed,
  normalizeReasoningEffort,
  piThinkingLevel,
  REASONING_EFFORTS,
  type AssistantConfig,
  type ReasoningEffort,
} from "./config.ts";
import {
  compactMessages,
  compactionTokenThreshold,
  createLlmSummarizer,
  decodeCompactionItem,
  encodeCompactionItem,
  splitUnits,
  summarizerModel,
} from "./compaction.ts";
import { isRecord } from "./guards.ts";
import { MemoryStore, memoryInstructions } from "./memory.ts";
import { resolveSkillReferences, SkillStore, skillsInstructions, skillDirectory } from "./skills.ts";
import type { HandoffStore } from "./handoffs.ts";
import { type SessionStore, messagesToSearchText } from "./sessions.ts";
import {
  handoffInboxTool,
  handoffInstructions,
  handoffReadTool,
  handoffSendTool,
  isServerToolName,
  memoryTool,
  namespaceServerTool,
  SERVER_TOOL_HEADER,
  SERVER_TOOL_INSTRUCTIONS,
  sessionRecentTool,
  sessionSearchTool,
  skillDeleteTool,
  skillImportTool,
  skillReadTool,
  skillSearchTool,
  skillWriteTool,
} from "./tools.ts";
import { createWorkspaceTools, WORKSPACE_INSTRUCTIONS, workspaceDirectory } from "./workspace.ts";
import { loadToolScope } from "./agent-config.ts";
import {
  mcpToolDenied,
  stripToolScope,
  toolAllowed,
  toolScopeInstructions,
  unmatchedAllowEntries,
  type ToolScope,
} from "./capabilities.ts";
import { mcpConfigTools, mcpLoginTool, mcpStatusTool, userMcpDir, type McpRegistry } from "./mcp.ts";
import {
  collectToolNames,
  convertInput,
  extractClientTools,
  outputCompactionItem,
  outputFunctionCallItem,
  outputReasoningItem,
  outputServerToolCallItem,
  outputServerToolResultItem,
  outputTextItem,
  responseShape,
  type ClientTool,
  type OutputItem,
  type RunUsage,
  type SseSink,
} from "./openai.ts";
import { formatTrace, toolResultText, type TraceMode } from "./trace.ts";
import type { RequestTelemetry } from "./telemetry.ts";

export class RequestError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly code = "invalid_request_error",
  ) {
    super(message);
    this.name = "RequestError";
  }
}

export function reasoningEffortsForConfig(
  config: Pick<AssistantConfig, "reasoningEffort" | "allowedReasoningEfforts">,
): ReasoningEffort[] {
  return Array.from(new Set([config.reasoningEffort, ...config.allowedReasoningEfforts]));
}

export function isReasoningEffortAllowed(
  config: Pick<AssistantConfig, "reasoningEffort" | "allowedReasoningEfforts">,
  effort: ReasoningEffort,
): boolean {
  return reasoningEffortsForConfig(config).includes(effort);
}

/** Last good tool scope per agent dir, kept so a broken config.yaml never widens access. */
const lastToolScopes = new Map<string, ToolScope>();

export function memoryDirectory(config: AssistantConfig, userId: string): string {
  return join(config.agentDir, "users", userId, "memories");
}

function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll("-", "")}`;
}

const DEFAULT_SOUL = `You are a helpful, direct assistant running inside a pi agent harness.
Prefer concise, factual answers. Use the tools you are given when they help.
When the user tells you a durable preference or fact about themselves, save it with the \`server_memory\` tool.`;

// One snapshot per process: edits to SOUL.md take effect on server restart, including for old chats.
const soulSnapshots = new Map<string, Promise<string>>();

function loadSoul(config: AssistantConfig): Promise<string> {
  const path = join(config.agentDir, "SOUL.md");
  let snapshot = soulSnapshots.get(path);
  if (!snapshot) {
    snapshot = readFile(path, "utf8").then(
      (soul) => soul.trim(),
      () => DEFAULT_SOUL,
    );
    soulSnapshots.set(path, snapshot);
  }
  return snapshot;
}

/**
 * Replaces the SOUL prefix of a stored prompt while keeping its frozen memory/skills snapshot.
 * Splits on the stable header of the server-tool block, so edits to its body still match.
 */
function withSoul(stored: string, soul: string): string {
  const marker = stored.indexOf(SERVER_TOOL_HEADER);
  return marker < 0 ? stored : `${soul}\n\n${stored.slice(marker)}`;
}

async function buildBaseSystemPrompt(
  config: AssistantConfig,
  userId: string,
  userHash: string,
  handoffStore: HandoffStore,
  agentIds: string[],
): Promise<string> {
  const store = new MemoryStore(memoryDirectory(config, userId), config.memoryLimits);
  const snapshot = await store.snapshot();
  const skills = await new SkillStore(skillDirectory(config, userId)).list();
  const targets = agentIds.filter((id) => id !== config.agentId);
  const pending = handoffStore.countPending({ userId, userHash, agent: config.agentId });
  return [
    await loadSoul(config),
    SERVER_TOOL_INSTRUCTIONS,
    WORKSPACE_INSTRUCTIONS,
    handoffInstructions(config.agentId, targets, pending),
    skillsInstructions(skills),
    store.render("memory", resolveSkillReferences(snapshot.memory, skills)),
    store.render("user", snapshot.user),
    memoryInstructions(config.memoryLimits),
  ].join("\n\n");
}

function instructionsText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (!Array.isArray(value)) return "";
  return value
    .flatMap((part) => {
      if (typeof part === "string") return [part];
      if (!isRecord(part)) return [];
      if (typeof part.text === "string") return [part.text];
      const nested = instructionsText(part.content);
      return nested ? [nested] : [];
    })
    .join("\n")
    .trim();
}

function numberField(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * OpenAI explicit compaction: a trailing `{"type":"compaction_trigger"}` input item
 * asks for a summary now, returning a single compaction item instead of a model turn.
 */
export function hasCompactionTrigger(body: Record<string, unknown>): boolean {
  const input = body.input;
  if (!Array.isArray(input)) return false;
  return input.some((item) => isRecord(item) && item.type === "compaction_trigger");
}

/** OpenAI server-side compaction: `context_management: [{type:"compaction", compact_threshold}]`. */
function requestCompactionThreshold(body: Record<string, unknown>): number | undefined {
  if (!Array.isArray(body.context_management)) return undefined;
  for (const entry of body.context_management) {
    if (!isRecord(entry) || entry.type !== "compaction") continue;
    const value = entry.compact_threshold;
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
  }
  return undefined;
}

function toolChoice(value: unknown): "auto" | "none" | "required" | { type: "function"; function: { name: string } } {
  if (value === "none" || value === "required" || value === "auto") return value;
  if (isRecord(value)) {
    const name =
      typeof value.name === "string"
        ? value.name
        : isRecord(value.function) && typeof value.function.name === "string"
          ? value.function.name
          : undefined;
    if (name) return { type: "function", function: { name } };
  }
  return "auto";
}

function clientToolStub(tool: ClientTool): AgentTool {
  return {
    name: tool.name,
    label: tool.name,
    description: tool.description,
    parameters: Type.Unsafe(tool.parameters),
    execute: async () => ({
      content: [{ type: "text", text: "Tool execution delegated to the client." }],
      details: { client: true },
      terminate: true,
    }),
  };
}

export interface RunOptions {
  config: AssistantConfig;
  model: Model<"openai-completions">;
  /** Agent id or backend alias supplied by the client; echoed in the response. */
  requestedModel: string;
  userId: string;
  /** Short API-key hash used to isolate sessions and workspaces. */
  userHash: string;
  sessionStore: SessionStore;
  handoffStore: HandoffStore;
  agentIds: string[];
  /** User ids allowed to use this agent; user-to-user handoff targets are validated against it. */
  knownUsers: string[];
  /** MCP connections for the agent; config is re-read per turn, so edits apply next turn. */
  mcpRegistry?: McpRegistry;
  body: Record<string, unknown>;
  /** Replay clients send the transcript; store only the new suffix against a stored prefix. */
  replay?: boolean;
  /** Replays: reuse the stored prefix (with server-tool traffic) and append the new tail. */
  restorePrefix?: boolean;
  /** Presentation-only trace of server tool calls; never sent to the model. */
  trace: TraceMode;
  telemetry?: RequestTelemetry;
  sse?: SseSink;
  signal?: AbortSignal;
}

interface Normalized {
  requestedModel: string;
  stream: boolean;
  store: boolean;
  previousResponseId?: string;
  clientTools: ClientTool[];
  toolsEcho: unknown[];
  parallelToolCalls: boolean;
  temperature: number;
  topP: number;
  maxOutputTokens?: number;
  metadata: Record<string, unknown>;
  reasoningEffort: ReasoningEffort;
  choice: ReturnType<typeof toolChoice>;
  input: unknown;
  rawInstructions: string;
}

export function requestReasoningEffort(body: Record<string, unknown>): ReasoningEffort | undefined {
  const nested = isRecord(body.reasoning) ? body.reasoning.effort : body.reasoning;
  const raw = nested ?? body.reasoning_effort;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") throw new RequestError("reasoning effort must be a string");
  const effort = normalizeReasoningEffort(raw);
  if (!effort) {
    throw new RequestError(`reasoning effort must be one of: ${REASONING_EFFORTS.join(", ")}`);
  }
  return effort;
}

function normalize(config: AssistantConfig, body: Record<string, unknown>, requestedModel: string): Normalized {
  if (body.previous_response_id !== undefined && body.previous_response_id !== null && typeof body.previous_response_id !== "string") {
    throw new RequestError("previous_response_id must be a string or null");
  }
  const maxOutputTokens = body.max_output_tokens;
  if (maxOutputTokens !== undefined && maxOutputTokens !== null && typeof maxOutputTokens !== "number") {
    throw new RequestError("max_output_tokens must be a number");
  }
  const requestedReasoningEffort = requestReasoningEffort(body);
  if (requestedReasoningEffort && !isReasoningEffortAllowed(config, requestedReasoningEffort)) {
    throw new RequestError(
      `Reasoning effort ${requestedReasoningEffort} is not allowed for agent ${config.agentId} ` +
        `(allowed: ${reasoningEffortsForConfig(config).join(", ")})`,
      400,
      "reasoning_effort_not_allowed",
    );
  }
  return {
    requestedModel,
    stream: body.stream === true,
    store: body.store !== false,
    previousResponseId: typeof body.previous_response_id === "string" ? body.previous_response_id : undefined,
    clientTools: extractClientTools(body.tools),
    toolsEcho: Array.isArray(body.tools) ? body.tools : [],
    parallelToolCalls: body.parallel_tool_calls !== false,
    temperature: numberField(body.temperature, 1),
    topP: numberField(body.top_p, 1),
    maxOutputTokens: typeof maxOutputTokens === "number" ? maxOutputTokens : undefined,
    metadata: isRecord(body.metadata) ? body.metadata : {},
    reasoningEffort: requestedReasoningEffort ?? config.reasoningEffort,
    choice: toolChoice(body.tool_choice),
    input: body.input,
    rawInstructions: instructionsText(body.instructions),
  };
}

export class ResponseEmitter {
  readonly output: OutputItem[] = [];
  readonly usage: RunUsage = { inputTokens: 0, cachedTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 };
  failure?: { code: string; message: string };
  incomplete = false;

  private message?: { id: string; text: string; index: number };
  /** What produced the last chunk in the open message: text or a trace block. */
  private messageTail?: "text" | "trace";
  private reasoning?: { id: string; text: string; index: number; item: OutputItem };
  private readonly serverToolArgs = new Map<string, unknown>();
  private readonly serverCallIds = new Set<string>();
  /** Trailing text of the last finished message, so a new message separates cleanly. */
  private trailingText = "";
  private readonly createdAt = Math.floor(Date.now() / 1000);

  constructor(
    private readonly options: {
      id: string;
      model: string;
      instructions: string;
      previousResponseId?: string;
      tools: unknown[];
      toolChoice: unknown;
      parallelToolCalls: boolean;
      temperature: number;
      topP: number;
      maxOutputTokens?: number;
      store: boolean;
      metadata: Record<string, unknown>;
      reasoningEffort: ReasoningEffort;
      clientToolNames: Set<string>;
      trace: TraceMode;
      sse?: SseSink;
      /** Encrypted compaction item emitted first for `context_management` requests. */
      compactionItem?: { id: string; encrypted: string };
    },
  ) {
    if (options.compactionItem) {
      this.output.push(
        outputCompactionItem(options.compactionItem.id, options.compactionItem.encrypted),
      );
    }
  }

  private get sse(): SseSink | undefined {
    return this.options.sse;
  }

  response(status: "in_progress" | "completed" | "failed" | "incomplete"): Record<string, unknown> {
    return responseShape({
      id: this.options.id,
      createdAt: this.createdAt,
      status,
      model: this.options.model,
      output: this.output,
      usage: this.usage,
      instructions: this.options.instructions,
      previousResponseId: this.options.previousResponseId,
      tools: this.options.tools,
      toolChoice: this.options.toolChoice,
      parallelToolCalls: this.options.parallelToolCalls,
      temperature: this.options.temperature,
      topP: this.options.topP,
      maxOutputTokens: this.options.maxOutputTokens,
      store: this.options.store,
      metadata: this.options.metadata,
      reasoningEffort: this.options.reasoningEffort === "off" ? null : this.options.reasoningEffort,
      error: this.failure,
      incompleteReason: this.incomplete ? "max_output_tokens" : undefined,
    });
  }

  start(): void {
    this.sse?.send("response.created", { response: this.response("in_progress") });
    this.sse?.send("response.in_progress", { response: this.response("in_progress") });
    for (const [index, item] of this.output.entries()) {
      this.sse?.send("response.output_item.added", { output_index: index, item });
      this.sse?.send("response.output_item.done", { output_index: index, item });
    }
  }

  private ensureMessageItem(): { id: string; text: string; index: number } {
    if (this.message) return this.message;
    const index = this.output.length;
    const id = newId("msg");
    this.message = { id, text: "", index };
    this.sse?.send("response.output_item.added", {
      output_index: index,
      item: { id, type: "message", status: "in_progress", role: "assistant", content: [] },
    });
    this.sse?.send("response.content_part.added", {
      item_id: id,
      output_index: index,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    });
    return this.message;
  }

  private finishMessage(): void {
    const message = this.message;
    this.message = undefined;
    if (!message || !message.text) return;
    // Traces close with a single newline between blocks; restore the blank line at the end.
    if (this.messageTail === "trace") {
      message.text += "\n";
      this.sse?.send("response.output_text.delta", {
        item_id: message.id,
        output_index: message.index,
        content_index: 0,
        delta: "\n",
        logprobs: [],
      });
    }
    this.messageTail = undefined;
    this.trailingText = message.text;
    const item = outputTextItem(message.id, message.text);
    this.output.push(item);
    const part = item.content?.[0];
    this.sse?.send("response.output_text.done", {
      item_id: message.id,
      output_index: message.index,
      content_index: 0,
      text: message.text,
    });
    this.sse?.send("response.content_part.done", {
      item_id: message.id,
      output_index: message.index,
      content_index: 0,
      part,
    });
    this.sse?.send("response.output_item.done", { output_index: message.index, item });
  }

  private ensureReasoningItem(): { id: string; text: string; index: number; item: OutputItem } {
    if (this.reasoning) return this.reasoning;
    const index = this.output.length;
    const id = newId("rs");
    const item = outputReasoningItem(id, "");
    // Reserve the slot now so the message index stays correct if text follows.
    this.output.push(item);
    this.reasoning = { id, text: "", index, item };
    this.sse?.send("response.output_item.added", {
      output_index: index,
      item: { id, type: "reasoning", status: "in_progress", summary: [] },
    });
    this.sse?.send("response.reasoning_summary_part.added", {
      item_id: id,
      output_index: index,
      summary_index: 0,
      part: { type: "summary_text", text: "" },
    });
    return this.reasoning;
  }

  private appendReasoning(delta: string): void {
    const reasoning = this.ensureReasoningItem();
    reasoning.text += delta;
    const part = reasoning.item.summary?.[0];
    if (part) part.text = reasoning.text;
    this.sse?.send("response.reasoning_summary_text.delta", {
      item_id: reasoning.id,
      output_index: reasoning.index,
      summary_index: 0,
      delta,
    });
  }

  private finishReasoning(): void {
    const reasoning = this.reasoning;
    this.reasoning = undefined;
    if (!reasoning) return;
    this.sse?.send("response.reasoning_summary_text.done", {
      item_id: reasoning.id,
      output_index: reasoning.index,
      summary_index: 0,
      text: reasoning.text,
    });
    this.sse?.send("response.reasoning_summary_part.done", {
      item_id: reasoning.id,
      output_index: reasoning.index,
      summary_index: 0,
      part: reasoning.item.summary?.[0],
    });
    this.sse?.send("response.output_item.done", { output_index: reasoning.index, item: reasoning.item });
  }

  private emitOutputItem(item: OutputItem): void {
    const index = this.output.length;
    this.output.push(item);
    this.sse?.send("response.output_item.added", {
      output_index: index,
      item: { ...item, status: "in_progress" },
    });
    this.sse?.send("response.output_item.done", { output_index: index, item });
  }

  private emitServerToolCall(call: ToolCall): void {
    const callId = call.id || newId("call");
    call.id = callId;
    this.emitOutputItem(outputServerToolCallItem(newId("stc"), callId, call.name, call.arguments));
    this.serverCallIds.add(callId);
  }

  private emitServerToolResult(callId: string, output: string, isError: boolean): void {
    this.emitOutputItem(outputServerToolResultItem(newId("str"), callId, output, isError));
  }

  private emitFunctionCall(call: ToolCall): void {
    const item = outputFunctionCallItem(newId("fc"), call.id || newId("call"), call.name, call.arguments);
    const index = this.output.length;
    this.output.push(item);
    this.sse?.send("response.output_item.added", {
      output_index: index,
      item: { ...item, status: "in_progress" },
    });
    this.sse?.send("response.function_call_arguments.delta", {
      item_id: item.id,
      output_index: index,
      delta: item.arguments ?? "{}",
    });
    this.sse?.send("response.function_call_arguments.done", {
      item_id: item.id,
      output_index: index,
      arguments: item.arguments ?? "{}",
    });
    this.sse?.send("response.output_item.done", { output_index: index, item });
  }

  private appendTrace(trace: string): void {
    if (!trace) return;
    const message = this.ensureMessageItem();
    const previous = message.text || this.trailingText;
    const prefix =
      this.messageTail === "trace"
        ? ""
        : !previous
          ? ""
          : previous.endsWith("\n\n")
            ? ""
            : previous.endsWith("\n")
              ? "\n"
              : "\n\n";
    // Blocks end with one newline: sequential traces stack on consecutive lines, and the
    // next text delta adds the blank line separator.
    const delta = `${prefix}${trace}\n`;
    message.text += delta;
    this.messageTail = "trace";
    this.sse?.send("response.output_text.delta", {
      item_id: message.id,
      output_index: message.index,
      content_index: 0,
      delta,
      logprobs: [],
    });
  }

  private addUsage(message: AssistantMessage): void {
    const usage = message.usage;
    const input = usage.input + usage.cacheRead + usage.cacheWrite;
    this.usage.inputTokens += input;
    this.usage.cachedTokens += usage.cacheRead;
    this.usage.outputTokens += usage.output;
    this.usage.totalTokens += usage.totalTokens || input + usage.output;
  }

  onEvent(event: AgentEvent): void {
    switch (event.type) {
      case "message_update": {
        const update = event.assistantMessageEvent;
        if (update.type === "thinking_delta") {
          this.appendReasoning(update.delta);
          return;
        }
        if (update.type === "thinking_end") {
          this.finishReasoning();
          return;
        }
        if (update.type !== "text_delta") return;
        const message = this.ensureMessageItem();
        const delta = this.messageTail === "trace" ? `\n${update.delta}` : update.delta;
        message.text += delta;
        this.messageTail = "text";
        this.sse?.send("response.output_text.delta", {
          item_id: message.id,
          output_index: message.index,
          content_index: 0,
          delta,
          logprobs: [],
        });
        return;
      }
      case "message_end": {
        const message = event.message;
        if (message.role !== "assistant") return;
        this.finishReasoning();
        this.addUsage(message);
        const hasServerCall = message.content.some(
          (part) => part.type === "toolCall" && isServerToolName(part.name),
        );
        const hasClientCall = message.content.some(
          (part) => part.type === "toolCall" && this.options.clientToolNames.has(part.name),
        );
        // Emit server tool calls as their own output items so clients can echo them
        // back on replay. Tool calls follow the message text, so close the message first.
        if (hasServerCall || hasClientCall) this.finishMessage();
        for (const part of message.content) {
          if (part.type !== "toolCall") continue;
          if (!part.id) part.id = newId("call");
          if (this.options.clientToolNames.has(part.name)) this.emitFunctionCall(part);
          else if (isServerToolName(part.name)) this.emitServerToolCall(part);
        }
        if (message.stopReason === "error" || message.stopReason === "aborted") {
          this.failure = {
            code: message.stopReason === "aborted" ? "cancelled" : "server_error",
            message: message.errorMessage || "The model request failed.",
          };
        } else if (message.stopReason === "length") {
          this.incomplete = true;
        }
        return;
      }
      case "tool_execution_start": {
        if (isServerToolName(event.toolName)) this.serverToolArgs.set(event.toolCallId, event.args);
        return;
      }
      case "tool_execution_end": {
        if (!isServerToolName(event.toolName)) return;
        const args = this.serverToolArgs.get(event.toolCallId);
        this.serverToolArgs.delete(event.toolCallId);
        if (this.serverCallIds.delete(event.toolCallId)) {
          this.emitServerToolResult(event.toolCallId, boundedServerToolResult(event.result), event.isError);
        }
        this.appendTrace(
          formatTrace({
            mode: this.options.trace,
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            args,
            result: event.result,
            isError: event.isError,
          }),
        );
        return;
      }
      default:
        return;
    }
  }

  complete(): Record<string, unknown> {
    this.finishReasoning();
    this.finishMessage();
    this.serverCallIds.clear();
    const status = this.failure ? "failed" : this.incomplete ? "incomplete" : "completed";
    const response = this.response(status);
    if (this.failure) {
      this.sse?.send("response.failed", { response });
    } else if (this.incomplete) {
      this.sse?.send("response.incomplete", { response });
    } else {
      this.sse?.send("response.completed", { response });
    }
    return response;
  }
}

/** Echoed server tool results are capped; the server's own transcript keeps the full copy. */
const SERVER_TOOL_RESULT_LIMIT = 16 * 1024;

function boundedServerToolResult(result: unknown): string {
  const text = toolResultText(result);
  if (text.length <= SERVER_TOOL_RESULT_LIMIT) return text;
  const chars = Array.from(text);
  if (chars.length <= SERVER_TOOL_RESULT_LIMIT) return text;
  const kept = chars.slice(0, SERVER_TOOL_RESULT_LIMIT).join("");
  return `${kept}…[truncated ${chars.length - SERVER_TOOL_RESULT_LIMIT} chars]`;
}

/** Stored transcripts omit client tool results; restore them from the client's replay. */
function withClientToolResults(stored: Message[], incoming: Message[]): Message[] {
  const pending = new Map<string, Message[]>();
  for (const message of incoming) {
    if (message.role !== "toolResult") continue;
    const list = pending.get(message.toolCallId);
    if (list) list.push(message);
    else pending.set(message.toolCallId, [message]);
  }
  const present = new Set<string>();
  for (const message of stored) {
    if (message.role === "toolResult") present.add(message.toolCallId);
  }
  const merged: Message[] = [];
  for (const message of stored) {
    merged.push(message);
    if (message.role !== "assistant") continue;
    for (const part of message.content) {
      if (part.type !== "toolCall" || present.has(part.id)) continue;
      const results = pending.get(part.id);
      if (!results) continue;
      merged.push(...results);
      present.add(part.id);
    }
  }
  return merged;
}

/**
 * Runs one Responses API request. Uses pi-agent-core's Agent as the loop:
 * server tools execute inline; client tools terminate the loop immediately and
 * are returned as function_call output items for the caller to execute.
 */
export async function runResponse(options: RunOptions): Promise<Record<string, unknown>> {
  const { config, model, requestedModel, userId, userHash, sessionStore, handoffStore, agentIds, body } = options;
  const normalized = normalize(config, body, requestedModel);

  const previous = normalized.previousResponseId
    ? sessionStore.get(normalized.previousResponseId, userHash)
    : null;
  if (normalized.previousResponseId && !previous) {
    throw new RequestError(`Unknown previous_response_id ${JSON.stringify(normalized.previousResponseId)}`, 404, "not_found");
  }

  const knownNames = collectToolNames(previous?.messages ?? []);
  const converted = convertInput(normalized.input, knownNames, (encrypted) =>
    decodeCompactionItem(encrypted, config.apiKey),
  );
  const history = previous?.messages ?? [];
  if (!history.length && !converted.messages.length) {
    throw new RequestError("input is required");
  }

  const storedBase = previous
    ? withSoul(stripToolScope(previous.systemPrompt), await loadSoul(config))
    : await buildBaseSystemPrompt(config, userId, userHash, handoffStore, agentIds);
  const instructions = [normalized.rawInstructions, ...converted.instructions].filter(Boolean).join("\n\n");

  const reservedClientTools = normalized.clientTools.filter((tool) => isServerToolName(tool.name));
  if (reservedClientTools.length) {
    throw new RequestError(
      `Client tool names must not use a reserved server prefix: ${reservedClientTools.map((tool) => tool.name).join(", ")}`,
      400,
      "invalid_tool_name",
    );
  }

  const contextMessages = [...history, ...converted.messages];
  const clientToolNames = new Set(normalized.clientTools.map((tool) => tool.name));
  const id = newId("resp");
  const keptIndexes: number[] = [];
  const storedContext = contextMessages.filter((message, index) => {
    if (message.role === "toolResult" && clientToolNames.has(message.toolName)) return false;
    keptIndexes.push(index);
    return true;
  });
  const conversation = sessionStore.resolveConversation({
    userHash,
    agentId: config.agentId,
    messages: storedContext,
    previousResponseId: normalized.previousResponseId,
    replay: options.replay === true,
    responseId: id,
  });
  const conversationId = conversation?.conversationId;
  const storedPrefix =
    options.restorePrefix && !normalized.previousResponseId ? conversation?.prefix : undefined;
  let effectiveStored: Message[];
  let effectiveContext: Message[];
  let deltaStart: number;
  if (storedPrefix) {
    const start = conversation?.start ?? 0;
    const fullStart = start === 0 ? 0 : (keptIndexes[start - 1] ?? -1) + 1;
    // Responses replays omit server-tool traffic; reuse the stored prefix (which has it)
    // and append only the client's new tail.
    effectiveStored = [...storedPrefix, ...storedContext.slice(start)];
    effectiveContext = [
      ...withClientToolResults(storedPrefix, contextMessages.slice(0, fullStart)),
      ...contextMessages.slice(fullStart),
    ];
    deltaStart = conversation?.forkFrom ? 0 : storedPrefix.length;
  } else {
    const skipTurns = conversation?.archivedTurns ?? 0;
    effectiveStored = skipTurns > 0 ? splitUnits(storedContext).slice(skipTurns).flat() : storedContext;
    effectiveContext = skipTurns > 0 ? splitUnits(contextMessages).slice(skipTurns).flat() : contextMessages;
    deltaStart = Math.max(0, (conversation?.start ?? 0) - (storedContext.length - effectiveStored.length));
  }
  if (conversation?.forkFrom) {
    // A branch gets its own chat log seeded from the fork point; carry the summary forward.
    const parentCompaction = sessionStore.latestCompaction(conversation.forkFrom, userHash);
    if (parentCompaction) {
      sessionStore.saveCompaction({
        conversationId: conversation.conversationId,
        userHash,
        agentId: config.agentId,
        createdAt: Date.now(),
        coveredTurns: parentCompaction.coveredTurns,
        keepTurns: parentCompaction.keepTurns,
        summarizedMessages: parentCompaction.summarizedMessages,
        summary: parentCompaction.summary,
        beforeTokens: parentCompaction.beforeTokens,
        afterTokens: parentCompaction.afterTokens,
      });
    }
  }
  // A replayed compaction item already sits at the head of converted.messages;
  // its coveredTurns count the original conversation, not the remaining tail.
  const previousCompaction =
    converted.compaction || !conversationId ? null : sessionStore.latestCompaction(conversationId, userHash);
  const validAgents = agentIds.filter((id) => id !== config.agentId);
  const scope = { userId, userHash, agent: config.agentId };
  const skills = new SkillStore(skillDirectory(config, userId));
  const handoffTranscript = messagesToSearchText(effectiveContext.slice(-20)).slice(-20_000);
  const registry = options.mcpRegistry;
  // Hot-read: flipping a flag in config.yaml applies to the next request, no restart.
  const toolScope = loadToolScope(config.agentDir, lastToolScopes.get(config.agentDir) ?? config.toolScope);
  lastToolScopes.set(config.agentDir, toolScope);
  const agentMcpAllowed = registry !== undefined && isAgentMcpAllowed(config, userId);
  const userMcpAllowed = registry !== undefined && isUserMcpAllowed(config, userId);
  const agentMcpScope = { dir: config.agentDir, registry: registry! };
  const userMcpScope = { dir: userMcpDir(config.agentDir, userId), registry: registry! };
  const mcpTools: AgentTool[] = registry
    ? [
        ...(await registry.toolsFor(config.agentDir)),
        ...(userMcpAllowed ? await registry.toolsFor(userMcpScope.dir) : []),
      ].filter((tool) => !mcpToolDenied(toolScope, tool.name))
    : [];
  const mcpControlTools: AgentTool[] = registry && (agentMcpAllowed || userMcpAllowed)
    ? [
        ...(agentMcpAllowed
          ? Object.values(mcpConfigTools(agentMcpScope)).map(namespaceServerTool)
          : []),
        ...(userMcpAllowed
          ? Object.values(mcpConfigTools(userMcpScope)).map(namespaceServerTool)
          : []),
        namespaceServerTool(mcpStatusTool(agentMcpAllowed ? agentMcpScope : userMcpScope)),
        ...(agentMcpAllowed ? [namespaceServerTool(mcpLoginTool(agentMcpScope))] : []),
        ...(userMcpAllowed ? [namespaceServerTool(mcpLoginTool(userMcpScope))] : []),
      ]
    : [];
  const serverTools: AgentTool[] = [
    namespaceServerTool(memoryTool(new MemoryStore(memoryDirectory(config, userId), config.memoryLimits))),
    namespaceServerTool(sessionSearchTool(sessionStore, userHash)),
    namespaceServerTool(sessionRecentTool(sessionStore, userHash)),
    namespaceServerTool(
      handoffSendTool({
        store: handoffStore,
        scope,
        skills,
        validAgents,
        validUsers: options.knownUsers.filter((id) => id !== userId),
        sourceResponseId: normalized.previousResponseId ?? null,
        transcript: handoffTranscript,
      }),
    ),
    namespaceServerTool(handoffInboxTool(handoffStore, scope)),
    namespaceServerTool(handoffReadTool(handoffStore, scope)),
    namespaceServerTool(skillReadTool(skills)),
    namespaceServerTool(skillWriteTool(skills)),
    namespaceServerTool(skillSearchTool(skills)),
    namespaceServerTool(skillDeleteTool(skills)),
    namespaceServerTool(skillImportTool(skills, handoffStore, scope)),
    ...createWorkspaceTools(workspaceDirectory(config, userHash), toolScope.shell).map((tool) =>
      namespaceServerTool(tool),
    ),
    ...mcpTools,
    ...mcpControlTools,
  ].filter((tool) => toolAllowed(toolScope, tool.name));
  const unmatched = unmatchedAllowEntries(toolScope, serverTools.map((tool) => tool.name));
  if (unmatched.length) {
    // A typo in tools.allow is a config bug: log it so it is not only a bare 500.
    console.error(
      `[capabilities] agent ${config.agentId}: tools.allow names unknown tools: ${unmatched.join(", ")}`,
    );
    throw new RequestError(
      `config.yaml toolAllow names tools this agent does not have: ${unmatched.join(", ")}`,
      500,
      "capability_config_error",
    );
  }
  const scopeInstructions = toolScopeInstructions(serverTools.map((tool) => tool.name), toolScope);
  // Client instructions are per request; the scope block is stored so the next turn
  // can rebuild it from the config that is current then.
  const storedPrompt = [storedBase, scopeInstructions].filter(Boolean).join("\n\n");
  const systemPrompt = [storedPrompt, instructions ? `# Client instructions\n${instructions}` : ""]
    .filter(Boolean)
    .join("\n\n");
  const tools: AgentTool[] = [...serverTools, ...normalized.clientTools.map(clientToolStub)];

  const requestThreshold = requestCompactionThreshold(body);
  const triggered = hasCompactionTrigger(body);
  const explicitCompaction = triggered || requestThreshold !== undefined;
  const compactionStarted = performance.now();
  const summaryModel = summarizerModel(model, config.compactionModel);
  const summarizer = createLlmSummarizer(summaryModel, config.apiKey);
  const previousState = previousCompaction
    ? { summary: previousCompaction.summary, coveredTurns: previousCompaction.coveredTurns }
    : null;
  const compaction = await compactMessages({
    systemPrompt,
    messages: effectiveContext,
    tools,
    // A triggered compaction folds everything into the summary; the client keeps its
    // own recent user messages verbatim around the returned compaction item.
    keepTurns: triggered ? 0 : config.compactionKeepTurns,
    thresholdTokens: triggered ? 1 : (requestThreshold ?? compactionTokenThreshold(config)),
    // Explicit compaction requests compact even when the agent default is off.
    autoCompact: config.autoCompact || explicitCompaction,
    force: triggered,
    previous: previousState,
    summarizer,
  });
  if (compaction.compacted) {
    console.log(
      `[compaction] agent=${config.agentId} user=${userHash} before=${compaction.beforeTokens} ` +
        `after=${compaction.afterTokens} dropped=${compaction.droppedMessages} covered=${compaction.coveredTurns}`,
    );
    options.telemetry?.recordCompaction({
      agent: config.agentId,
      created: Boolean(compaction.entry),
      reused: !compaction.entry,
      beforeTokens: compaction.beforeTokens,
      afterTokens: compaction.afterTokens,
      coveredTurns: compaction.coveredTurns,
      keepTurns: config.compactionKeepTurns,
      summarizedMessages: compaction.entry?.summarizedMessages ?? 0,
      durationMs: performance.now() - compactionStarted,
      model: summaryModel.id,
    });
  }
  const savedCompaction =
    normalized.store && compaction.entry
      ? sessionStore.saveCompaction({
          conversationId: conversationId ?? id,
          userHash,
          agentId: config.agentId,
          createdAt: Date.now(),
          ...compaction.entry,
        })
      : undefined;
  // Server-side (`context_management`) and triggered compaction return the item in
  // the response so clients replay it like the hosted API.
  const emittedCompaction =
    explicitCompaction && compaction.entry?.summary
      ? {
          id: savedCompaction?.id ?? newId("cmp"),
          encrypted: encodeCompactionItem(
            {
              summary: compaction.entry.summary,
              coveredTurns: compaction.entry.coveredTurns,
              keepTurns: config.compactionKeepTurns,
              createdAt: Date.now(),
              beforeTokens: compaction.beforeTokens,
              afterTokens: compaction.afterTokens,
              ...(savedCompaction ? { id: savedCompaction.id } : {}),
              ...(conversationId ? { conversationId } : {}),
            },
            config.apiKey,
          ),
        }
      : undefined;
  // The whole effective context is initial state; `prompt([])` runs the model
  // without replaying those messages as events. Passing them to `prompt()` made
  // pi emit `message_end` for replayed assistant turns, re-sending old tool calls.
  const initialMessages = compaction.messages;

  const emitter = new ResponseEmitter({
    id,
    model: normalized.requestedModel,
    instructions,
    previousResponseId: normalized.previousResponseId,
    tools: normalized.toolsEcho,
    toolChoice: normalized.choice,
    parallelToolCalls: normalized.parallelToolCalls,
    temperature: normalized.temperature,
    topP: normalized.topP,
    maxOutputTokens: normalized.maxOutputTokens,
    store: normalized.store,
    metadata: normalized.metadata,
    reasoningEffort: normalized.reasoningEffort,
    clientToolNames,
    trace: options.trace,
    sse: options.sse,
    ...(emittedCompaction ? { compactionItem: emittedCompaction } : {}),
  });

  if (triggered) {
    if (!emittedCompaction) throw new RequestError("input is too short to compact");
    emitter.usage.inputTokens = compaction.beforeTokens;
    emitter.usage.outputTokens = Math.ceil((compaction.entry?.summary.length ?? 0) / 4);
    emitter.usage.totalTokens = emitter.usage.inputTokens + emitter.usage.outputTokens;
    emitter.start();
    return emitter.complete();
  }

  if (config.maxInputTokens > 0 && compaction.afterTokens > config.maxInputTokens) {
    throw new RequestError(
      `Estimated input is ${compaction.afterTokens} tokens, over the configured limit of ${config.maxInputTokens}`,
      400,
      "context_length_exceeded",
    );
  }

  const agent = new Agent({
    initialState: {
      systemPrompt,
      model,
      messages: initialMessages,
      tools,
      // Clients spell the top tier `max`; pi and the backend take `xhigh`.
      thinkingLevel: piThinkingLevel(normalized.reasoningEffort),
    },
    getApiKey: () => config.apiKey,
    toolExecution: normalized.parallelToolCalls ? "parallel" : "sequential",
    streamFn: (streamModel, context, streamOptions) => {
      // Agent widens Model<Api>; our initial state and registry guarantee openai-completions.
      const typedModel: Model<"openai-completions"> = streamModel as Model<"openai-completions">;
      const streamArgs = {
        ...streamOptions,
        temperature: normalized.temperature,
        maxTokens: normalized.maxOutputTokens,
        toolChoice: normalized.choice,
      };
      return streamSimpleOpenAICompletions(typedModel, context, streamArgs);
    },
    afterToolCall: async ({ assistantMessage }) => {
      const hasClientCall = assistantMessage.content.some(
        (part) => part.type === "toolCall" && clientToolNames.has(part.name),
      );
      return hasClientCall ? { terminate: true } : undefined;
    },
  });

  emitter.start();
  const abort = () => agent.abort();
  options.signal?.addEventListener("abort", abort, { once: true });
  agent.subscribe((event) => emitter.onEvent(event));
  try {
    await agent.prompt([]);
  } finally {
    options.signal?.removeEventListener("abort", abort);
  }

  const response = emitter.complete();
  const usage = emitter.usage;
  options.telemetry?.recordUsage(
    {
      model: config.modelId,
      input_tokens: Math.max(0, usage.inputTokens - usage.cachedTokens),
      output_tokens: usage.outputTokens,
      cached_input_tokens: usage.cachedTokens,
    },
    { "assistant.agent": config.agentId, "assistant.username": userId, "assistant.response_id": id },
  );

  if (normalized.store) {
    const newMessages = agent.state.messages.slice(initialMessages.length);
    const storedMessages = [
      ...effectiveStored,
      ...newMessages.filter((message) => !(message.role === "toolResult" && clientToolNames.has(message.toolName))),
    ];
    try {
      sessionStore.save({
        responseId: id,
        conversationId: conversationId ?? id,
        start: deltaStart,
        previousResponseId: normalized.previousResponseId ?? null,
        userHash,
        agentId: config.agentId,
        createdAt: Date.now(),
        systemPrompt: storedPrompt,
        messages: storedMessages,
        response,
        replay: options.replay === true,
      });
    } catch (error) {
      console.error(`[sessions] failed to save ${id} for agent ${config.agentId}: ${String(error)}`);
    }
    if (config.rawLogTurns > 0) {
      try {
        const archived = sessionStore.archiveRawLogs({
          conversationId: conversationId ?? id,
          userHash,
          keepTurns: config.rawLogTurns,
          documentsDir: join(workspaceDirectory(config, userHash), "documents"),
        });
        if (archived) {
          console.log(
            `[compaction] archived agent=${config.agentId} user=${userHash} turns=${archived.archivedTurns} ` +
              `document=${archived.documentPath}`,
          );
          options.telemetry?.recordArchive({
            agent: config.agentId,
            archivedTurns: archived.archivedTurns,
            documentPath: archived.documentPath,
          });
        }
      } catch (error) {
        console.error(`[sessions] failed to archive raw logs for ${conversationId ?? id}: ${String(error)}`);
      }
    }
  }

  return response;
}

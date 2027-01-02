import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ImageContent, Message, TextContent } from "@mariozechner/pi-ai";
import { messageToText, splitUnits } from "./compaction.ts";
import type { AssistantConfig } from "./config.ts";
import { isServerToolName } from "./tools.ts";

const MAX_SEARCH_TEXT = 500_000;
const CONTEXT_TEXT_LIMIT = 1_000;
const REPLAY_CANDIDATES = 20;
// ponytail: fuzzy fallback scans the newest N message rows; switch to an FTS5 table if history outgrows it.
const FUZZY_SCAN_ROWS = 5_000;
const RECENT_CHARS = 4_000;

export interface SessionRecord {
  responseId: string;
  /** Conversation this turn belongs to; inherited through the response chain or a replayed transcript. */
  conversationId: string;
  previousResponseId?: string | null;
  userHash: string;
  agentId: string;
  createdAt: number;
  systemPrompt: string;
  /** Full effective transcript up to and including this turn. */
  messages: Message[];
  response: Record<string, unknown>;
}

export interface SessionSave extends Omit<SessionRecord, "conversationId"> {
  /** Conversation resolved before the run; omitted for a new conversation. */
  conversationId?: string;
  /** Delta start already computed by the caller (avoids replay scans after archival). */
  start?: number;
  /**
   * Chat clients replay the whole transcript on every request. When true, an existing
   * stored transcript that is a prefix of this one is reused and only the new suffix is
   * written, instead of copying the conversation again.
   */
  replay?: boolean;
}

export interface CompactionRecord {
  id: string;
  conversationId: string;
  userHash: string;
  agentId: string;
  createdAt: number;
  /** Conversation units replaced by `summary`; the tail after this stays verbatim. */
  coveredTurns: number;
  keepTurns: number;
  summarizedMessages: number;
  summary: string;
  beforeTokens: number;
  afterTokens: number;
}

export interface CompactionSave extends Omit<CompactionRecord, "id"> {}

export interface ConversationMeta {
  conversationId: string;
  archivedTurns: number;
  documentPath?: string;
}

export interface ArchiveResult {
  archivedTurns: number;
  documentPath: string;
}

export interface SessionSearchResult {
  response_id: string;
  conversation_id: string;
  created_at: number;
  /** chat_log row id; pass to `context` to fetch the surrounding messages. */
  message_id: number;
  snippet: string;
}

export interface SessionContextMessage {
  response_id: string;
  created_at: number;
  role: string;
  text: string;
}

export interface RecentConversationMessage {
  role: "user" | "assistant";
  text: string;
}

export interface RecentConversation {
  conversation_id: string;
  updated_at: number;
  /** User/assistant text only: tool calls, tool results, and thinking are stripped. */
  messages: RecentConversationMessage[];
  /** True when older messages were dropped by the per-conversation character budget. */
  truncated: boolean;
  /** Workspace markdown holding turns archived after compaction; read it with `server_read`. */
  document_path?: string;
}

export function sessionFile(config: AssistantConfig): string {
  return join(config.agentDir, "sessions.db");
}

function contentText(content: string | (TextContent | ImageContent)[]): string {
  if (typeof content === "string") return content;
  return content
    .map((part) => (part.type === "text" ? part.text : "[image]"))
    .join("\n");
}

/** Searchable projection of a transcript: text, tool names, and tool arguments. */
export function messagesToSearchText(messages: Message[]): string {
  const parts: string[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      parts.push(contentText(message.content));
      continue;
    }
    if (message.role === "toolResult") {
      parts.push(`${message.toolName}: ${contentText(message.content)}`);
      continue;
    }
    for (const part of message.content) {
      if (part.type === "text") parts.push(part.text);
      else if (part.type === "toolCall") parts.push(`${part.name}(${JSON.stringify(part.arguments)})`);
    }
  }
  return parts.filter(Boolean).join("\n").slice(0, MAX_SEARCH_TEXT);
}

function snippet(text: string, query: string): string {
  const index = text.toLowerCase().indexOf(query.toLowerCase());
  if (index < 0) return text.slice(0, 240);
  const start = Math.max(0, index - 100);
  const end = Math.min(text.length, index + query.length + 140);
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

function truncate(value: string, limit = CONTEXT_TEXT_LIMIT): string {
  // Array.from avoids splitting a surrogate pair at the limit.
  const chars = Array.from(value);
  return chars.length > limit ? `${chars.slice(0, limit).join("")}…` : value;
}

/** Portable text of one message: user/assistant prose only, no tool calls, results, or thinking. */
function conversationText(message: Message): string {
  if (message.role === "user") return contentText(message.content).trim();
  if (message.role !== "assistant") return "";
  return message.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n")
    .trim();
}

/** Levenshtein distance capped at `max`, so long words bail out early. */
function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const value = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + cost);
      current.push(value);
      if (value < rowMin) rowMin = value;
    }
    if (rowMin > max) return max + 1;
    previous = current;
  }
  return previous[b.length]!;
}

/** Smallest edit distance from `token` to any word, or undefined when nothing is close enough. */
function bestTokenDistance(token: string, words: string[]): number | undefined {
  const allowed = token.length >= 4 ? 1 : 0;
  let best: number | undefined;
  for (const word of words) {
    if (word === token) return 0;
    if (allowed === 0) continue;
    const distance = editDistance(token, word, allowed);
    if (distance <= allowed && (best === undefined || distance < best)) best = distance;
  }
  return best;
}

function fingerprint(message: Message, visibleOnly: boolean): string | undefined {
  if (message.role === "user") return JSON.stringify(["user", message.content]);
  if (message.role === "toolResult") {
    if (visibleOnly && isServerToolName(message.toolName)) return undefined;
    return JSON.stringify([
      "toolResult",
      message.toolCallId,
      message.toolName,
      message.content,
      message.isError,
    ]);
  }
  const parts = message.content.flatMap((part) => {
    if (part.type === "thinking") return [];
    if (visibleOnly && part.type === "toolCall" && isServerToolName(part.name)) return [];
    if (part.type === "text") return [JSON.stringify(["text", part.text])];
    return [JSON.stringify(["toolCall", part.id, part.name, part.arguments])];
  });
  if (visibleOnly && !parts.length) return undefined;
  return JSON.stringify(["assistant", parts]);
}

function projections(messages: Message[], visibleOnly: boolean): string[] {
  const keys: string[] = [];
  for (const message of messages) {
    const key = fingerprint(message, visibleOnly);
    if (key !== undefined) keys.push(key);
  }
  return keys;
}

function isPrefix(prefix: string[], all: string[]): boolean {
  return prefix.length > 0 && prefix.length <= all.length && prefix.every((key, index) => key === all[index]);
}

/** Index just past the nth visible message; `record.messages` may interleave server-tool traffic. */
function indexAfterVisible(messages: Message[], count: number): number {
  let seen = 0;
  for (let index = 0; index < messages.length; index++) {
    if (fingerprint(messages[index]!, true) === undefined) continue;
    seen++;
    if (seen === count) return index + 1;
  }
  return messages.length;
}

/**
 * Append-only conversation storage.
 *
 * `session` holds one row per API turn (`response_id`) with its response payload and
 * the conversation it belongs to. `chat_log` holds the messages that turn added,
 * keyed by `session_id` (foreign key) with the turn timestamp. A turn stores only its
 * delta: Responses turns extend their parent chain, and replayed chat transcripts
 * reuse a stored prefix instead of copying the whole conversation.
 *
 * Search matches individual chat_log rows; `context` then fetches the matched row's
 * siblings with `ORDER BY created_at, id` window filters.
 */
export class SessionStore {
  private readonly db: Database;

  constructor(readonly file: string) {
    mkdirSync(dirname(file), { recursive: true });
    this.db = new Database(file, { create: true });
    this.db.run("PRAGMA journal_mode = WAL");
    this.db.run("PRAGMA synchronous = NORMAL");
    this.db.run("PRAGMA busy_timeout = 5000");
    this.migrate();
  }

  private migrate(): void {
    const versionRow = this.db.query("PRAGMA user_version").get() as { user_version?: number } | null;
    const version = Number(versionRow?.user_version ?? 0);
    const columns = this.db.query("PRAGMA table_info(session)").all() as { name: string }[];
    const legacy = columns.length > 0 && !columns.some((column) => column.name === "conversation_id");
    if (legacy) this.db.run("ALTER TABLE session RENAME TO session_legacy");
    this.createTables();
    if (legacy) this.migrateLegacy();
    if (version < 2) {
      // Production databases from before per-conversation metadata still have session rows.
      const backfill = this.db.run(`
        INSERT OR IGNORE INTO conversation (id, user_hash, agent_id, created_at, updated_at)
        SELECT conversation_id, user_hash, agent_id, MIN(created_at), MAX(created_at)
        FROM session GROUP BY conversation_id, user_hash, agent_id
      `);
      this.db.run("PRAGMA user_version = 2");
      if (backfill.changes > 0) {
        console.log(`[sessions] backfilled ${backfill.changes} conversation rows`);
      }
    }
  }

  private createTables(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS session (
        response_id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        previous_response_id TEXT,
        user_hash TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        system_prompt TEXT NOT NULL,
        response TEXT NOT NULL,
        checkpoint INTEGER NOT NULL DEFAULT 0
      )
    `);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS chat_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES session(response_id),
        conversation_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        role TEXT NOT NULL,
        message TEXT NOT NULL,
        search_text TEXT NOT NULL
      )
    `);
    this.db.run("CREATE INDEX IF NOT EXISTS idx_session_user_agent_created ON session(user_hash, agent_id, created_at DESC)");
    this.db.run("CREATE INDEX IF NOT EXISTS idx_session_conversation ON session(conversation_id, created_at)");
    this.db.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_log_session_seq ON chat_log(session_id, seq)");
    this.db.run("CREATE INDEX IF NOT EXISTS idx_chat_log_conversation ON chat_log(conversation_id, created_at, id)");
    this.db.run(`
      CREATE TABLE IF NOT EXISTS compaction (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        user_hash TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        covered_turns INTEGER NOT NULL,
        keep_turns INTEGER NOT NULL,
        summarized_messages INTEGER NOT NULL,
        summary TEXT NOT NULL,
        before_tokens INTEGER NOT NULL,
        after_tokens INTEGER NOT NULL
      )
    `);
    this.db.run(
      "CREATE INDEX IF NOT EXISTS idx_compaction_conversation ON compaction(conversation_id, user_hash, created_at DESC)",
    );
    this.db.run(`
      CREATE TABLE IF NOT EXISTS conversation (
        id TEXT PRIMARY KEY,
        user_hash TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        archived_turns INTEGER NOT NULL DEFAULT 0,
        document_path TEXT
      )
    `);
  }

  /** One-time import of the old full-snapshot schema (`messages`/`search_text` blobs). */
  private migrateLegacy(): void {
    const rows = this.db.query("SELECT * FROM session_legacy ORDER BY created_at").all() as Record<
      string,
      unknown
    >[];
    const byId = new Map(rows.map((row) => [String(row.response_id), row]));
    const conversationOf = (responseId: string): string => {
      let current = responseId;
      const seen = new Set<string>();
      while (!seen.has(current)) {
        seen.add(current);
        const previous = byId.get(current)?.previous_response_id;
        if (previous === null || previous === undefined) break;
        current = String(previous);
      }
      return current;
    };

    this.db.transaction(() => {
      for (const row of rows) {
        const responseId = String(row.response_id);
        this.insertTurn(
          {
            responseId,
            conversationId: conversationOf(responseId),
            previousResponseId: row.previous_response_id === null ? null : String(row.previous_response_id),
            userHash: String(row.user_hash),
            agentId: String(row.agent_id),
            createdAt: Number(row.created_at),
            systemPrompt: String(row.system_prompt),
            response: JSON.parse(String(row.response)) as Record<string, unknown>,
            checkpoint: 1,
          },
          JSON.parse(String(row.messages)) as Message[],
        );
      }
      this.db.run("DROP TABLE session_legacy");
    })();
  }

  /** Inserts a turn and its message rows; replaces any previous rows for the same turn. */
  private insertTurn(
    record: Omit<SessionRecord, "messages"> & { checkpoint?: number },
    delta: Message[],
  ): void {
    this.db
      .prepare(
        `INSERT INTO session (
          response_id, conversation_id, previous_response_id, user_hash, agent_id,
          created_at, system_prompt, response, checkpoint
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(response_id) DO UPDATE SET
          conversation_id = excluded.conversation_id,
          previous_response_id = excluded.previous_response_id,
          user_hash = excluded.user_hash,
          agent_id = excluded.agent_id,
          created_at = excluded.created_at,
          system_prompt = excluded.system_prompt,
          response = excluded.response,
          checkpoint = excluded.checkpoint`,
      )
      .run(
        record.responseId,
        record.conversationId,
        record.previousResponseId ?? null,
        record.userHash,
        record.agentId,
        record.createdAt,
        record.systemPrompt,
        JSON.stringify(record.response),
        record.checkpoint ?? 0,
      );
    this.db
      .prepare(
        `INSERT INTO conversation (id, user_hash, agent_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at`,
      )
      .run(record.conversationId, record.userHash, record.agentId, record.createdAt, record.createdAt);
    this.db.run("DELETE FROM chat_log WHERE session_id = ?", [record.responseId]);
    const insert = this.db.prepare(
      `INSERT INTO chat_log (session_id, conversation_id, seq, created_at, role, message, search_text)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    delta.forEach((message, index) => {
      insert.run(
        record.responseId,
        record.conversationId,
        index,
        record.createdAt,
        message.role,
        JSON.stringify(message),
        messagesToSearchText([message]),
      );
    });
  }

  private resolve(options: {
    userHash: string;
    agentId: string;
    responseId: string;
    messages: Message[];
    previousResponseId?: string | null;
    replay?: boolean;
  }): {
    conversationId: string;
    start: number;
    checkpoint?: number;
    forkFrom?: string;
    archivedTurns?: number;
    /** Stored messages matched by a replay, including server-tool traffic. */
    prefix?: Message[];
  } | undefined {
    if (options.previousResponseId) {
      const parent = this.get(options.previousResponseId, options.userHash);
      if (parent) {
        const sibling = this.db
          .query("SELECT 1 AS n FROM session WHERE previous_response_id = ? AND user_hash = ? LIMIT 1")
          .get(options.previousResponseId, options.userHash);
        if (sibling) {
          // Branching from an already-extended turn starts a fresh conversation seeded below.
          return { conversationId: options.responseId || parent.conversationId, start: 0, forkFrom: parent.conversationId };
        }
        const start = isPrefix(projections(parent.messages, false), projections(options.messages, false))
          ? parent.messages.length
          : 0;
        // A rewritten transcript (legacy snapshot, branch) becomes a checkpoint.
        return { conversationId: parent.conversationId, start, checkpoint: start === 0 ? 1 : 0 };
      }
    }
    if (!options.replay) return undefined;

    const rows = this.db
      .query(
        `SELECT response_id FROM session
         WHERE user_hash = ? AND agent_id = ? AND response_id <> ?
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(options.userHash, options.agentId, options.responseId, REPLAY_CANDIDATES) as {
      response_id: string;
    }[];
    const incomingUnits = splitUnits(options.messages);
    let best:
      | {
          conversationId: string;
          start: number;
          length: number;
          archivedTurns: number;
          prefix: Message[];
          forkFrom?: string;
        }
      | undefined;
    for (const row of rows) {
      const prior = this.get(row.response_id, options.userHash);
      if (!prior) continue;
      const archived = this.conversationMeta(prior.conversationId, options.userHash)?.archivedTurns ?? 0;
      const sliced = archived > 0 ? incomingUnits.slice(archived).flat() : options.messages;
      const incoming = projections(sliced, true);
      const prefix = projections(prior.messages, true);
      if (!isPrefix(prefix, incoming)) continue;
      // A lone visible message is too weak a replay match unless the client has a new tail.
      if (prefix.length < 2 && incoming.length <= prefix.length) continue;
      if (best && prefix.length <= best.length) continue;
      const newest = this.db
        .query(
          `SELECT response_id FROM session
           WHERE conversation_id = ? AND user_hash = ?
           ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        )
        .get(prior.conversationId, options.userHash) as { response_id: string } | null;
      const fork = newest !== null && newest.response_id !== prior.responseId;
      best = {
        conversationId: fork ? options.responseId || prior.conversationId : prior.conversationId,
        ...(fork ? { forkFrom: prior.conversationId } : {}),
        start: options.messages.length - sliced.length + indexAfterVisible(sliced, prefix.length),
        length: prefix.length,
        archivedTurns: archived,
        prefix: prior.messages,
      };
    }
    return best;
  }

  /** Conversation and delta start for a request, before its turn is saved. */
  resolveConversation(options: {
    userHash: string;
    agentId: string;
    messages: Message[];
    previousResponseId?: string | null;
    replay?: boolean;
    responseId?: string;
  }):
    | { conversationId: string; start: number; forkFrom?: string; archivedTurns?: number; prefix?: Message[] }
    | undefined {
    const resolved = this.resolve({ ...options, responseId: options.responseId ?? "" });
    return resolved
      ? {
          conversationId: resolved.conversationId,
          start: resolved.start,
          ...(resolved.forkFrom ? { forkFrom: resolved.forkFrom } : {}),
          ...(resolved.archivedTurns ? { archivedTurns: resolved.archivedTurns } : {}),
          ...(resolved.prefix ? { prefix: resolved.prefix } : {}),
        }
      : undefined;
  }

  private candidates(
    record: SessionSave,
  ): { conversationId: string; start: number; checkpoint?: number } | undefined {
    return this.resolve({
      userHash: record.userHash,
      agentId: record.agentId,
      responseId: record.responseId,
      messages: record.messages,
      previousResponseId: record.previousResponseId,
      replay: record.replay,
    });
  }

  saveCompaction(record: CompactionSave): CompactionRecord {
    const id = `cmp_${randomUUID().replaceAll("-", "")}`;
    this.db
      .prepare(
        `INSERT INTO compaction (
          id, conversation_id, user_hash, agent_id, created_at, covered_turns,
          keep_turns, summarized_messages, summary, before_tokens, after_tokens
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        record.conversationId,
        record.userHash,
        record.agentId,
        record.createdAt,
        record.coveredTurns,
        record.keepTurns,
        record.summarizedMessages,
        record.summary,
        record.beforeTokens,
        record.afterTokens,
      );
    return { id, ...record };
  }

  latestCompaction(conversationId: string, userHash: string): CompactionRecord | null {
    const row = this.db
      .query(
        `SELECT * FROM compaction
         WHERE conversation_id = ? AND user_hash = ?
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(conversationId, userHash) as Record<string, unknown> | null;
    if (!row) return null;
    return {
      id: String(row.id),
      conversationId: String(row.conversation_id),
      userHash: String(row.user_hash),
      agentId: String(row.agent_id),
      createdAt: Number(row.created_at),
      coveredTurns: Number(row.covered_turns),
      keepTurns: Number(row.keep_turns),
      summarizedMessages: Number(row.summarized_messages),
      summary: String(row.summary),
      beforeTokens: Number(row.before_tokens),
      afterTokens: Number(row.after_tokens),
    };
  }

  save(record: SessionSave): void {
    const resume =
      record.start !== undefined
        ? { conversationId: record.conversationId ?? record.responseId, start: record.start }
        : this.candidates(record);
    const conversationId = record.conversationId ?? resume?.conversationId ?? record.responseId;
    const start = resume?.start ?? 0;
    const delta = record.messages.slice(start);
    const checkpoint = record.start !== undefined ? (record.previousResponseId && start === 0 ? 1 : 0) : (resume?.checkpoint ?? 0);
    this.db.transaction(() => {
      this.insertTurn({ ...record, conversationId, checkpoint }, delta);
    })();
  }

  private transcript(responseId: string, userHash: string): Message[] {
    const turn = this.db
      .query(
        "SELECT conversation_id, previous_response_id FROM session WHERE response_id = ? AND user_hash = ?",
      )
      .get(responseId, userHash) as
      | { conversation_id: string; previous_response_id: string | null }
      | null;
    if (!turn) return [];

    // Chat replays are linear: order the conversation's rows and stop at this turn's last row.
    if (!turn.previous_response_id) {
      const rows = this.db
        .query(
          `SELECT c.message AS message
           FROM chat_log c JOIN session s ON s.response_id = c.session_id
           WHERE s.conversation_id = ? AND s.user_hash = ?
             AND c.id <= (SELECT MAX(id) FROM chat_log WHERE session_id = ?)
           ORDER BY c.id ASC`,
        )
        .all(turn.conversation_id, userHash, responseId) as { message: string }[];
      return rows.map((row) => JSON.parse(row.message) as Message);
    }

    // Responses chains: walk parents and stop at the nearest checkpoint.
    const rows = this.db
      .query(
        `WITH RECURSIVE chain(response_id, previous_response_id, depth, checkpoint) AS (
           SELECT response_id, previous_response_id, 0, checkpoint
           FROM session WHERE response_id = ? AND user_hash = ?
           UNION ALL
           SELECT s.response_id, s.previous_response_id, chain.depth + 1, s.checkpoint
           FROM session s JOIN chain ON s.response_id = chain.previous_response_id
           WHERE s.user_hash = ? AND chain.checkpoint = 0
         )
         SELECT c.message AS message
         FROM chat_log c JOIN chain ON c.session_id = chain.response_id
         ORDER BY chain.depth DESC, c.seq ASC`,
      )
      .all(responseId, userHash, userHash) as { message: string }[];
    return rows.map((row) => JSON.parse(row.message) as Message);
  }

  get(responseId: string, userHash: string): SessionRecord | null {
    const row = this.db
      .query("SELECT * FROM session WHERE response_id = ? AND user_hash = ?")
      .get(responseId, userHash) as Record<string, unknown> | null;
    if (!row) return null;
    return {
      responseId: String(row.response_id),
      conversationId: String(row.conversation_id),
      previousResponseId: row.previous_response_id === null ? null : String(row.previous_response_id),
      userHash: String(row.user_hash),
      agentId: String(row.agent_id),
      createdAt: Number(row.created_at),
      systemPrompt: String(row.system_prompt),
      messages: this.transcript(responseId, userHash),
      response: JSON.parse(String(row.response)) as Record<string, unknown>,
    };
  }

  search(
    userHash: string,
    query: string,
    limit = 5,
    responseId?: string,
    conversationId?: string,
  ): SessionSearchResult[] {
    const needle = query.trim();
    if (!needle) return [];
    const capped = Math.max(1, Math.min(20, Math.floor(limit)));
    const rows = this.db
      .query(
        `SELECT s.response_id, s.conversation_id, s.created_at, c.id, c.search_text
         FROM chat_log c JOIN session s ON s.response_id = c.session_id
         WHERE s.user_hash = ?
           AND instr(lower(c.search_text), lower(?)) > 0
           AND (? IS NULL OR s.response_id = ?)
           AND (? IS NULL OR s.conversation_id = ?)
         ORDER BY s.created_at DESC, c.seq ASC
         LIMIT ?`,
      )
      .all(
        userHash,
        needle,
        responseId ?? null,
        responseId ?? null,
        conversationId ?? null,
        conversationId ?? null,
        capped,
      ) as {
      response_id: string;
      conversation_id: string;
      created_at: number;
      id: number;
      search_text: string;
    }[];
    const hits = rows.map((row) => ({
      response_id: row.response_id,
      conversation_id: row.conversation_id,
      created_at: row.created_at,
      message_id: row.id,
      snippet: snippet(row.search_text, needle),
    }));
    return hits.length ? hits : this.searchFuzzy(userHash, needle, capped, responseId, conversationId);
  }

  /**
   * Typo/multi-word tolerant fallback, used only when exact matching finds nothing:
   * every query token must fuzzy-match a message token (allowing one edits for length ≥ 4),
   * and hits are ranked by how close the matched tokens are.
   */
  private searchFuzzy(
    userHash: string,
    query: string,
    limit: number,
    responseId?: string,
    conversationId?: string,
  ): SessionSearchResult[] {
    const tokens = query
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean);
    if (!tokens.length) return [];
    const rows = this.db
      .query(
        `SELECT s.response_id, s.conversation_id, s.created_at, c.id, c.search_text
         FROM chat_log c JOIN session s ON s.response_id = c.session_id
         WHERE s.user_hash = ?
           AND c.role IN ('user', 'assistant')
           AND (? IS NULL OR s.response_id = ?)
           AND (? IS NULL OR s.conversation_id = ?)
         ORDER BY s.created_at DESC, c.id DESC
         LIMIT ?`,
      )
      .all(
        userHash,
        responseId ?? null,
        responseId ?? null,
        conversationId ?? null,
        conversationId ?? null,
        FUZZY_SCAN_ROWS,
      ) as {
      response_id: string;
      conversation_id: string;
      created_at: number;
      id: number;
      search_text: string;
    }[];
    const scored: { hit: SessionSearchResult; score: number }[] = [];
    for (const row of rows) {
      const words = row.search_text
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter(Boolean);
      if (!words.length) continue;
      let score = 0;
      let matched = true;
      for (const token of tokens) {
        const best = bestTokenDistance(token, words);
        if (best === undefined) {
          matched = false;
          break;
        }
        score += best;
      }
      if (!matched) continue;
      scored.push({
        score,
        hit: {
          response_id: row.response_id,
          conversation_id: row.conversation_id,
          created_at: row.created_at,
          message_id: row.id,
          snippet: truncate(row.search_text, 240),
        },
      });
    }
    return scored
      .sort((a, b) => a.score - b.score || b.hit.created_at - a.hit.created_at)
      .slice(0, limit)
      .map((entry) => entry.hit);
  }

  /**
   * The last `limit` conversations of this user, newest first, with user and assistant
   * text only. Tool calls, tool results, and thinking are dropped so the transcript
   * stays portable between harnesses with different tool sets.
   */
  recent(userHash: string, limit = 5, maxChars = RECENT_CHARS): RecentConversation[] {
    const capped = Math.max(1, Math.min(20, Math.floor(limit)));
    const rows = this.db
      .query(
        `SELECT id AS conversation_id, updated_at FROM conversation
         WHERE user_hash = ? ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(userHash, capped) as { conversation_id: string; updated_at: number }[];
    return rows
      .map((row) => this.conversation(userHash, row.conversation_id, maxChars))
      .filter((entry): entry is RecentConversation => entry !== null);
  }

  /** One conversation's portable transcript, or null when it is not this user's. */
  conversation(
    userHash: string,
    conversationId: string,
    maxChars = RECENT_CHARS,
  ): RecentConversation | null {
    const meta = this.db
      .query("SELECT updated_at, archived_turns, document_path FROM conversation WHERE id = ? AND user_hash = ?")
      .get(conversationId, userHash) as
      | { updated_at: number; archived_turns: number; document_path: string | null }
      | null;
    if (!meta) return null;
    const rows = this.db
      .query("SELECT role, message FROM chat_log WHERE conversation_id = ? ORDER BY id DESC")
      .all(conversationId) as { role: string; message: string }[];
    const messages: RecentConversationMessage[] = [];
    let chars = 0;
    let truncated = false;
    for (const entry of rows) {
      const text = conversationText(JSON.parse(entry.message) as Message);
      if (!text) continue;
      if (chars + text.length > maxChars) {
        truncated = true;
        break;
      }
      chars += text.length;
      messages.unshift({ role: entry.role as RecentConversationMessage["role"], text });
    }
    const archived = meta.archived_turns > 0 && meta.document_path !== null;
    return {
      conversation_id: conversationId,
      updated_at: meta.updated_at,
      messages,
      truncated: truncated || archived,
      ...(archived ? { document_path: meta.document_path! } : {}),
    };
  }

  /** Messages surrounding one search hit, ordered by turn timestamp then insertion order. */
  context(userHash: string, messageId: number, before = 3, after = 3): SessionContextMessage[] {
    const hit = this.db
      .query(
        `SELECT c.id, c.session_id, c.conversation_id, c.created_at, c.role, c.search_text
         FROM chat_log c JOIN session s ON s.response_id = c.session_id
         WHERE c.id = ? AND s.user_hash = ?`,
      )
      .get(messageId, userHash) as Record<string, unknown> | null;
    if (!hit) return [];

    const conversationId = String(hit.conversation_id);
    const createdAt = Number(hit.created_at);
    const previous = this.db
      .query(
        `SELECT session_id, created_at, role, search_text FROM chat_log
         WHERE conversation_id = ?
           AND (created_at < ? OR (created_at = ? AND id < ?))
         ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(conversationId, createdAt, createdAt, Number(hit.id), Math.max(0, Math.floor(before))) as Record<
      string,
      unknown
    >[];
    const next = this.db
      .query(
        `SELECT session_id, created_at, role, search_text FROM chat_log
         WHERE conversation_id = ?
           AND (created_at > ? OR (created_at = ? AND id > ?))
         ORDER BY created_at ASC, id ASC LIMIT ?`,
      )
      .all(conversationId, createdAt, createdAt, Number(hit.id), Math.max(0, Math.floor(after))) as Record<
      string,
      unknown
    >[];

    const shape = (row: Record<string, unknown>): SessionContextMessage => ({
      response_id: String(row.session_id),
      created_at: Number(row.created_at),
      role: String(row.role),
      text: truncate(String(row.search_text)),
    });
    return [...previous.reverse().map(shape), shape(hit), ...next.map(shape)];
  }

  conversationMeta(conversationId: string, userHash: string): ConversationMeta | null {
    const row = this.db
      .query("SELECT * FROM conversation WHERE id = ? AND user_hash = ?")
      .get(conversationId, userHash) as Record<string, unknown> | null;
    if (!row) return null;
    return {
      conversationId: String(row.id),
      archivedTurns: Number(row.archived_turns),
      ...(row.document_path === null ? {} : { documentPath: String(row.document_path) }),
    };
  }

  /**
   * Moves already-summarized raw turns into a markdown document so the per-conversation
   * log stays bounded. Only turns covered by the latest compaction are archived, so the
   * effective context (summary + tail) is unchanged.
   */
  archiveRawLogs(options: {
    conversationId: string;
    userHash: string;
    keepTurns: number;
    documentsDir: string;
  }): ArchiveResult | null {
    if (options.keepTurns < 0) return null;
    const compacted = this.latestCompaction(options.conversationId, options.userHash);
    if (!compacted || compacted.coveredTurns <= 0) return null;

    const rows = this.db
      .query(
        "SELECT id, message FROM chat_log WHERE conversation_id = ? ORDER BY id ASC",
      )
      .all(options.conversationId) as { id: number; message: string }[];
    const units: { id: number; message: Message }[][] = [];
    for (const row of rows) {
      const message = JSON.parse(row.message) as Message;
      const last = units[units.length - 1];
      if (message.role === "user" || !last) units.push([{ id: row.id, message }]);
      else last.push({ id: row.id, message });
    }
    const archivable = Math.min(units.length - options.keepTurns, compacted.coveredTurns);
    if (archivable <= 0) return null;

    const archived = units.slice(0, archivable);
    mkdirSync(options.documentsDir, { recursive: true });
    const documentPath = join(options.documentsDir, `${options.conversationId}.md`);
    const body = archived
      .map((unit) => {
        const when = new Date(unit[0]!.message.timestamp || Date.now()).toISOString();
        return `## ${when}\n\n${unit.map((entry) => messageToText(entry.message)).join("\n\n")}`;
      })
      .join("\n\n");
    appendFileSync(
      documentPath,
      `${existsSync(documentPath) ? "" : `# Conversation ${options.conversationId}\n\n`}${body}\n\n`,
      "utf8",
    );

    const ids = archived.flat().map((entry) => entry.id);
    this.db.transaction(() => {
      this.db
        .prepare(`DELETE FROM chat_log WHERE id IN (${ids.map(() => "?").join(",")})`)
        .run(...ids);
      this.db
        .prepare(
          `UPDATE conversation SET archived_turns = archived_turns + ?, document_path = ?
           WHERE id = ? AND user_hash = ?`,
        )
        .run(archivable, documentPath, options.conversationId, options.userHash);
      this.db
        .prepare(
          `UPDATE compaction SET covered_turns = MAX(0, covered_turns - ?)
           WHERE conversation_id = ? AND user_hash = ?`,
        )
        .run(archivable, options.conversationId, options.userHash);
    })();
    return { archivedTurns: archivable, documentPath };
  }

  /** Updates the agent id stored on this agent's rows after its directory is renamed. */
  renameAgent(from: string, to: string): void {
    this.db.run("UPDATE session SET agent_id = ? WHERE agent_id = ?", [to, from]);
    this.db.run("UPDATE conversation SET agent_id = ? WHERE agent_id = ?", [to, from]);
    this.db.run("UPDATE compaction SET agent_id = ? WHERE agent_id = ?", [to, from]);
  }

  close(): void {
    this.db.close();
  }
}

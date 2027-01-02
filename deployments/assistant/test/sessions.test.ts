import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, Message } from "@mariozechner/pi-ai";
import { SessionStore } from "../src/sessions.ts";

const dirs: string[] = [];
const stores: SessionStore[] = [];

async function dbFile(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "assistant-sessions-"));
  dirs.push(dir);
  return join(dir, "sessions.db");
}

function open(file: string): SessionStore {
  const store = new SessionStore(file);
  stores.push(store);
  return store;
}

function user(text: string): Message {
  return { role: "user", content: text, timestamp: 1 };
}

function assistant(parts: AssistantMessage["content"]): Message {
  return {
    role: "assistant",
    content: parts,
    api: "openai-completions",
    provider: "test",
    model: "test",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: parts.some((part) => part.type === "toolCall") ? "toolUse" : "stop",
    timestamp: 2,
  };
}

function text(value: string): AssistantMessage["content"][number] {
  return { type: "text", text: value };
}

function toolCall(id: string, name: string): AssistantMessage["content"][number] {
  return { type: "toolCall", id, name, arguments: {} };
}

function toolResult(callId: string, name: string, value: string): Message {
  return {
    role: "toolResult",
    toolCallId: callId,
    toolName: name,
    content: [{ type: "text", text: value }],
    isError: false,
    timestamp: 3,
  };
}

function rowCount(file: string, table: string): number {
  const db = new Database(file);
  const row = db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
  db.close();
  return row.n;
}

afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("SessionStore", () => {
  it("persists transcripts across store instances and filters by user hash", async () => {
    const file = await dbFile();
    const messages = [user("the vault path is /srv/vault"), assistant([text("I will remember that.")])];
    const first = open(file);
    first.save({
      responseId: "resp_1",
      previousResponseId: null,
      userHash: "user-a",
      agentId: "default",
      createdAt: 100,
      systemPrompt: "system",
      messages,
      response: { id: "resp_1", status: "completed" },
    });
    first.save({
      responseId: "resp_2",
      previousResponseId: "resp_1",
      userHash: "user-b",
      agentId: "default",
      createdAt: 200,
      systemPrompt: "system",
      messages,
      response: { id: "resp_2", status: "completed" },
    });
    first.close();
    stores.pop();

    const second = open(file);
    const record = second.get("resp_1", "user-a");
    expect(record?.messages).toEqual(messages);
    expect(record?.response).toEqual({ id: "resp_1", status: "completed" });
    expect(record?.previousResponseId).toBeNull();
    expect(record?.conversationId).toBe("resp_1");
    expect(second.get("resp_1", "user-b")).toBeNull();
    expect(second.get("resp_2", "user-b")?.previousResponseId).toBe("resp_1");
  });

  it("stores only the new suffix of a previous_response_id chain", async () => {
    const file = await dbFile();
    const store = open(file);
    const turn1 = [user("one"), assistant([text("first")])];
    const turn2 = [...turn1, user("two"), assistant([text("second")])];
    store.save({
      responseId: "resp_1",
      previousResponseId: null,
      userHash: "user-a",
      agentId: "default",
      createdAt: 100,
      systemPrompt: "system",
      messages: turn1,
      response: { id: "resp_1" },
    });
    store.save({
      responseId: "resp_2",
      previousResponseId: "resp_1",
      userHash: "user-a",
      agentId: "default",
      createdAt: 200,
      systemPrompt: "system",
      messages: turn2,
      response: { id: "resp_2" },
    });

    expect(store.get("resp_1", "user-a")?.messages).toEqual(turn1);
    expect(store.get("resp_2", "user-a")?.messages).toEqual(turn2);
    expect(store.get("resp_2", "user-a")?.conversationId).toBe("resp_1");
    expect(rowCount(file, "chat_log")).toBe(4);
  });

  it("resumes a replayed chat transcript and ignores hidden server-tool traffic", async () => {
    const file = await dbFile();
    const store = open(file);
    const turn1 = [
      user("hi"),
      assistant([toolCall("srv_1", "server_memory")]),
      toolResult("srv_1", "server_memory", "saved"),
      assistant([text("ok")]),
    ];
    store.save({
      responseId: "resp_c1",
      previousResponseId: null,
      userHash: "user-a",
      agentId: "default",
      createdAt: 100,
      systemPrompt: "system",
      messages: turn1,
      response: { id: "resp_c1" },
      replay: true,
    });

    // Chat clients replay only what they saw: no server tool calls or results.
    const turn2 = [
      user("hi"),
      assistant([text("ok")]),
      user("again"),
      assistant([toolCall("srv_2", "server_memory")]),
      toolResult("srv_2", "server_memory", "saved"),
      assistant([text("done")]),
    ];
    store.save({
      responseId: "resp_c2",
      previousResponseId: null,
      userHash: "user-a",
      agentId: "default",
      createdAt: 100,
      systemPrompt: "system",
      messages: turn2,
      response: { id: "resp_c2" },
      replay: true,
    });

    const second = store.get("resp_c2", "user-a");
    expect(second?.conversationId).toBe("resp_c1");
    // turn1 (4 rows) + turn2's new suffix (user, server call, result, final text).
    expect(rowCount(file, "chat_log")).toBe(8);
    expect(second?.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
      "assistant",
      "user",
      "assistant",
      "toolResult",
      "assistant",
    ]);
    expect(JSON.stringify(second?.messages).match(/"hi"/g)).toHaveLength(1);
  });

  it("forks a replayed branch when the matched session is not the newest", async () => {
    const store = open(await dbFile());
    const turn1 = [user("hi"), assistant([text("ok")])];
    store.save({
      responseId: "resp_1",
      userHash: "user-a",
      agentId: "default",
      createdAt: 100,
      systemPrompt: "system",
      messages: turn1,
      response: { id: "resp_1" },
      replay: true,
    });
    store.save({
      responseId: "resp_2",
      userHash: "user-a",
      agentId: "default",
      createdAt: 200,
      systemPrompt: "system",
      messages: [...turn1, user("again"), assistant([text("done")])],
      response: { id: "resp_2" },
      replay: true,
    });
    expect(store.get("resp_2", "user-a")?.conversationId).toBe("resp_1");

    const resolved = store.resolveConversation({
      userHash: "user-a",
      agentId: "default",
      messages: [...turn1, user("edited"), assistant([text("changed")])],
      replay: true,
      responseId: "resp_3",
    });
    expect(resolved).toMatchObject({
      conversationId: "resp_3",
      forkFrom: "resp_1",
      start: 2,
      prefix: turn1,
    });
  });

  it("does not resume a stored session from a lone visible message without a new tail", async () => {
    const store = open(await dbFile());
    store.save({
      responseId: "resp_1",
      userHash: "user-a",
      agentId: "default",
      createdAt: 100,
      systemPrompt: "system",
      messages: [user("retry me")],
      response: { id: "resp_1" },
      replay: true,
    });
    expect(
      store.resolveConversation({
        userHash: "user-a",
        agentId: "default",
        messages: [user("retry me")],
        replay: true,
        responseId: "resp_2",
      }),
    ).toBeUndefined();
    expect(
      store.resolveConversation({
        userHash: "user-a",
        agentId: "default",
        messages: [user("retry me"), user("next")],
        replay: true,
        responseId: "resp_3",
      })?.conversationId,
    ).toBe("resp_1");
  });

  it("starts a new conversation when a replay shares no stored prefix", async () => {
    const store = open(await dbFile());
    store.save({
      responseId: "resp_a",
      userHash: "user-a",
      agentId: "default",
      createdAt: 100,
      systemPrompt: "system",
      messages: [user("first chat"), assistant([text("ok")])],
      response: { id: "resp_a" },
      replay: true,
    });
    store.save({
      responseId: "resp_b",
      userHash: "user-a",
      agentId: "default",
      createdAt: 200,
      systemPrompt: "system",
      messages: [user("different chat"), assistant([text("sure")])],
      response: { id: "resp_b" },
      replay: true,
    });
    expect(store.get("resp_b", "user-a")?.conversationId).toBe("resp_b");
  });

  it("searches only the requesting user's messages and returns sibling context", async () => {
    const store = open(await dbFile());
    const turn1 = [user("the vault path is /srv/vault"), assistant([text("noted")])];
    const turn2 = [...turn1, user("where is it?"), assistant([text("still /srv/vault")])];
    for (const [responseId, userHash] of [
      ["resp_a", "user-a"],
      ["resp_b", "user-b"],
    ] as const) {
      store.save({
        responseId,
        userHash,
        agentId: "default",
        createdAt: 1,
        systemPrompt: "system",
        messages: turn1,
        response: { id: responseId },
      });
      store.save({
        responseId: `${responseId}_2`,
        previousResponseId: responseId,
        userHash,
        agentId: "default",
        createdAt: 2,
        systemPrompt: "system",
        messages: turn2,
        response: { id: `${responseId}_2` },
      });
    }

    const results = store.search("user-a", "VAULT");
    expect(results).toHaveLength(2);
    expect(results.every((result) => result.response_id.startsWith("resp_a"))).toBe(true);
    expect(results[0]?.conversation_id).toBe("resp_a");
    expect(results[0]?.snippet.toLowerCase()).toContain("vault");

    const match = store.search("user-a", "where is it")[0]!;
    expect(store.context("user-a", match.message_id, 2, 2).map((message) => message.text)).toEqual([
      "the vault path is /srv/vault",
      "noted",
      "where is it?",
      "still /srv/vault",
    ]);
    expect(store.context("user-b", match.message_id)).toEqual([]);
    expect(store.search("user-a", "VAULT", 5, "resp_b")).toEqual([]);
    expect(store.search("user-a", "missing")).toEqual([]);
  });

  it("stores the latest compaction per conversation and user", async () => {
    const store = open(await dbFile());
    store.saveCompaction({
      conversationId: "conv_1",
      userHash: "user-a",
      agentId: "default",
      createdAt: 100,
      coveredTurns: 2,
      keepTurns: 2,
      summarizedMessages: 4,
      summary: "OLD",
      beforeTokens: 900,
      afterTokens: 100,
    });
    store.saveCompaction({
      conversationId: "conv_1",
      userHash: "user-a",
      agentId: "default",
      createdAt: 200,
      coveredTurns: 3,
      keepTurns: 2,
      summarizedMessages: 6,
      summary: "NEW",
      beforeTokens: 1_200,
      afterTokens: 80,
    });
    store.saveCompaction({
      conversationId: "conv_1",
      userHash: "user-b",
      agentId: "default",
      createdAt: 300,
      coveredTurns: 1,
      keepTurns: 2,
      summarizedMessages: 2,
      summary: "OTHER",
      beforeTokens: 500,
      afterTokens: 50,
    });

    expect(store.latestCompaction("conv_1", "user-a")).toMatchObject({ summary: "NEW", coveredTurns: 3 });
    expect(store.latestCompaction("conv_1", "user-b")?.summary).toBe("OTHER");
    expect(store.latestCompaction("conv_2", "user-a")).toBeNull();
  });

  it("resolves a conversation before saving and respects an explicit conversation", async () => {
    const file = await dbFile();
    const store = open(file);
    const turn1 = [user("hi"), assistant([text("ok")])];
    store.save({
      responseId: "resp_1",
      userHash: "user-a",
      agentId: "default",
      createdAt: 100,
      systemPrompt: "system",
      messages: turn1,
      response: { id: "resp_1" },
      replay: true,
    });

    const replay = [...turn1, user("again"), assistant([text("done")])];
    expect(
      store.resolveConversation({
        userHash: "user-a",
        agentId: "default",
        messages: replay.slice(0, -1),
        replay: true,
        responseId: "resp_2",
      })?.conversationId,
    ).toBe("resp_1");
    expect(
      store.resolveConversation({
        userHash: "user-a",
        agentId: "default",
        messages: replay,
        previousResponseId: "resp_1",
        responseId: "resp_2",
      })?.conversationId,
    ).toBe("resp_1");

    store.save({
      responseId: "resp_2",
      conversationId: "resp_1",
      previousResponseId: null,
      userHash: "user-a",
      agentId: "default",
      createdAt: 200,
      systemPrompt: "system",
      messages: replay,
      response: { id: "resp_2" },
      replay: true,
    });
    expect(store.get("resp_2", "user-a")?.conversationId).toBe("resp_1");
    expect(rowCount(file, "chat_log")).toBe(4);
  });

  it("starts a new conversation when branching from an extended response", async () => {
    const store = open(await dbFile());
    const turn1 = [user("hi"), assistant([text("ok")])];
    store.save({
      responseId: "resp_1",
      userHash: "user-a",
      agentId: "default",
      createdAt: 100,
      systemPrompt: "system",
      messages: turn1,
      response: { id: "resp_1" },
      replay: true,
    });

    const continued = [...turn1, user("again"), assistant([text("done")])];
    expect(
      store.resolveConversation({
        userHash: "user-a",
        agentId: "default",
        messages: continued,
        previousResponseId: "resp_1",
        responseId: "resp_2",
      }),
    ).toMatchObject({ conversationId: "resp_1" });
    store.save({
      responseId: "resp_2",
      previousResponseId: "resp_1",
      userHash: "user-a",
      agentId: "default",
      createdAt: 200,
      systemPrompt: "system",
      messages: continued,
      response: { id: "resp_2" },
    });

    const branch = [...turn1, user("other"), assistant([text("branch")])];
    expect(
      store.resolveConversation({
        userHash: "user-a",
        agentId: "default",
        messages: branch,
        previousResponseId: "resp_1",
        responseId: "resp_3",
      }),
    ).toMatchObject({ conversationId: "resp_3", start: 0, forkFrom: "resp_1" });
    store.save({
      responseId: "resp_3",
      conversationId: "resp_3",
      previousResponseId: "resp_1",
      start: 0,
      userHash: "user-a",
      agentId: "default",
      createdAt: 300,
      systemPrompt: "system",
      messages: branch,
      response: { id: "resp_3" },
    });
    expect(store.get("resp_3", "user-a")?.conversationId).toBe("resp_3");
    // Branching writes checkpoint 1, so the transcript carries only this branch.
    expect(store.get("resp_3", "user-a")?.messages).toEqual([...turn1, user("other"), assistant([text("branch")])]);

    const next = [...branch, user("next"), assistant([text("n")])];
    expect(
      store.resolveConversation({
        userHash: "user-a",
        agentId: "default",
        messages: next,
        previousResponseId: "resp_3",
        responseId: "resp_4",
      }),
    ).toMatchObject({ conversationId: "resp_3" });
  });

  it("archives covered raw turns to a document and keeps replay offsets aligned", async () => {
    const store = open(await dbFile());
    const documents = await mkdtemp(join(tmpdir(), "assistant-documents-"));
    dirs.push(documents);
    const units = [1, 2, 3, 4, 5, 6].flatMap((n) => [user(`u${n}`), assistant([text(`a${n}`)])]);
    store.save({
      responseId: "resp_a",
      userHash: "user-a",
      agentId: "default",
      createdAt: 100,
      systemPrompt: "system",
      messages: units,
      response: { id: "resp_a" },
      replay: true,
    });
    store.saveCompaction({
      conversationId: "resp_a",
      userHash: "user-a",
      agentId: "default",
      createdAt: 150,
      coveredTurns: 4,
      keepTurns: 4,
      summarizedMessages: 8,
      summary: "SUMMARY",
      beforeTokens: 1_000,
      afterTokens: 100,
    });

    const archived = store.archiveRawLogs({
      conversationId: "resp_a",
      userHash: "user-a",
      keepTurns: 4,
      documentsDir: documents,
    });
    expect(archived?.archivedTurns).toBe(2);
    const document = await Bun.file(join(documents, "resp_a.md")).text();
    expect(document).toContain("u1");
    expect(document).toContain("a1");
    expect(document).not.toContain("u5");
    expect(store.get("resp_a", "user-a")?.messages).toHaveLength(8);
    expect(store.latestCompaction("resp_a", "user-a")?.coveredTurns).toBe(2);
    expect(store.conversationMeta("resp_a", "user-a")).toMatchObject({ archivedTurns: 2 });

    const replay = [...units, user("u7")];
    const resolved = store.resolveConversation({
      userHash: "user-a",
      agentId: "default",
      messages: replay,
      replay: true,
      responseId: "resp_b",
    });
    expect(resolved).toMatchObject({ conversationId: "resp_a", archivedTurns: 2, start: 12 });
  });

  it("upgrades a master-branch database in place", async () => {
    const file = await dbFile();
    const master = new Database(file, { create: true });
    master.run(`
      CREATE TABLE session (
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
    master.run(`
      CREATE TABLE chat_log (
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
    master.prepare("INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      "resp_1", "resp_1", null, "user-a", "default", 100, "system", '{"id":"resp_1"}', 0,
    );
    master.prepare("INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      "resp_2", "resp_1", "resp_1", "user-a", "default", 200, "system", '{"id":"resp_2"}', 0,
    );
    const insertLog = master.prepare(
      "INSERT INTO chat_log (session_id, conversation_id, seq, created_at, role, message, search_text) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    const turn1 = [user("hi"), assistant([text("ok")])];
    const turn2 = [user("again"), assistant([text("done")])];
    turn1.forEach((message, seq) => insertLog.run("resp_1", "resp_1", seq, 100, message.role, JSON.stringify(message), "log"));
    turn2.forEach((message, seq) => insertLog.run("resp_2", "resp_1", seq, 200, message.role, JSON.stringify(message), "log"));
    master.close();

    const store = open(file);
    expect(store.get("resp_2", "user-a")?.messages).toEqual([...turn1, ...turn2]);
    expect(store.conversationMeta("resp_1", "user-a")).toMatchObject({ archivedTurns: 0 });
    expect(store.latestCompaction("resp_1", "user-a")).toBeNull();

    const next = [...turn1, ...turn2, user("next"), assistant([text("n")])];
    store.save({
      responseId: "resp_3",
      conversationId: "resp_1",
      start: 4,
      previousResponseId: "resp_2",
      userHash: "user-a",
      agentId: "default",
      createdAt: 300,
      systemPrompt: "system",
      messages: next,
      response: { id: "resp_3" },
    });
    expect(store.get("resp_3", "user-a")?.messages).toEqual(next);
    expect(rowCount(file, "chat_log")).toBe(6);

    const version = new Database(file);
    expect(version.query("PRAGMA user_version").get()).toMatchObject({ user_version: 2 });
    version.close();
  });

  it("returns recent conversations newest first with prose only", async () => {
    const store = open(await dbFile());
    store.save({
      responseId: "resp_old",
      userHash: "user-a",
      agentId: "default",
      createdAt: 10,
      systemPrompt: "system",
      messages: [user("first question"), assistant([text("first answer")])],
      response: { id: "resp_old" },
    });
    // Second conversation: includes server tool traffic that must not leak into the transcript.
    store.save({
      responseId: "resp_new",
      userHash: "user-a",
      agentId: "default",
      createdAt: 20,
      systemPrompt: "system",
      messages: [
        user("second question"),
        assistant([toolCall("srv_1", "server_bash"), text("running it")]),
        toolResult("srv_1", "server_bash", "sensitive output"),
      ],
      response: { id: "resp_new" },
    });
    // Another user's conversation must never surface.
    store.save({
      responseId: "resp_bob",
      userHash: "user-b",
      agentId: "default",
      createdAt: 30,
      systemPrompt: "system",
      messages: [user("bob question"), assistant([text("bob answer")])],
      response: { id: "resp_bob" },
    });

    const recent = store.recent("user-a", 5);
    expect(recent.map((entry) => entry.conversation_id)).toEqual(["resp_new", "resp_old"]);
    expect(recent[0]?.messages).toEqual([
      { role: "user", text: "second question" },
      { role: "assistant", text: "running it" },
    ]);
    expect(JSON.stringify(recent)).not.toContain("sensitive output");
    expect(JSON.stringify(recent)).not.toContain("server_bash");
    expect(store.recent("user-a", 1)).toHaveLength(1);
    expect(store.conversation("user-a", "resp_new")?.messages).toHaveLength(2);
    expect(store.conversation("user-a", "resp_bob")).toBeNull();
  });

  it("truncates a long recent conversation to its latest messages", async () => {
    const store = open(await dbFile());
    store.save({
      responseId: "resp_long",
      userHash: "user-a",
      agentId: "default",
      createdAt: 1,
      systemPrompt: "system",
      messages: [
        user("old question"),
        assistant([text("old answer")]),
        user("new question"),
        assistant([text("new answer")]),
      ],
      response: { id: "resp_long" },
    });
    const conversation = store.conversation("user-a", "resp_long", 20);
    expect(conversation?.truncated).toBe(true);
    expect(conversation?.messages.at(-1)?.text).toBe("new answer");
    expect(conversation?.messages.length).toBeLessThan(4);
  });

  it("falls back to fuzzy search when exact matching finds nothing", async () => {
    const store = open(await dbFile());
    store.save({
      responseId: "resp_fuzzy",
      userHash: "user-a",
      agentId: "default",
      createdAt: 1,
      systemPrompt: "system",
      messages: [user("the homelab vault path is /srv/vault"), assistant([text("noted")])],
      response: { id: "resp_fuzzy" },
    });

    // Exact hit still wins.
    expect(store.search("user-a", "vault")[0]?.response_id).toBe("resp_fuzzy");
    // Typo and reordered multi-word queries resolve to the same conversation.
    expect(store.search("user-a", "homelob")[0]?.conversation_id).toBe("resp_fuzzy");
    expect(store.search("user-a", "path vault")[0]?.conversation_id).toBe("resp_fuzzy");
    // Nonsense stays empty instead of returning unrelated rows.
    expect(store.search("user-a", "zzzzqqqq")).toEqual([]);
  });

  it("restricts fuzzy and recent lookups to the requesting user and conversation", async () => {
    const store = open(await dbFile());
    store.save({
      responseId: "resp_a",
      userHash: "user-a",
      agentId: "default",
      createdAt: 1,
      systemPrompt: "system",
      messages: [user("alpha topic about kubernetes")],
      response: { id: "resp_a" },
    });
    store.save({
      responseId: "resp_b",
      userHash: "user-a",
      agentId: "default",
      createdAt: 2,
      systemPrompt: "system",
      messages: [user("beta topic about kubernetes")],
      response: { id: "resp_b" },
    });
    expect(store.search("user-a", "kuberntes", 5, undefined, "resp_a")).toHaveLength(1);
    expect(store.search("user-a", "kuberntes", 5, undefined, "resp_a")[0]?.conversation_id).toBe("resp_a");
    expect(store.search("user-b", "kuberntes")).toEqual([]);
  });

  it("migrates the legacy full-snapshot schema into turns and chat rows", async () => {
    const file = await dbFile();
    const messages = [user("the vault path is /srv/vault"), assistant([text("I will remember that.")])];
    const legacy = new Database(file, { create: true });
    legacy.run(`
      CREATE TABLE session (
        response_id TEXT PRIMARY KEY,
        previous_response_id TEXT,
        user_hash TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        system_prompt TEXT NOT NULL,
        messages TEXT NOT NULL,
        response TEXT NOT NULL,
        search_text TEXT NOT NULL
      )
    `);
    legacy
      .prepare("INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run("resp_1", null, "user-a", "default", 100, "system", JSON.stringify(messages), '{"id":"resp_1"}', "vault");
    legacy.close();

    const store = open(file);
    expect(store.get("resp_1", "user-a")?.messages).toEqual(messages);
    expect(rowCount(file, "chat_log")).toBe(2);
    expect(store.search("user-a", "vault")[0]?.response_id).toBe("resp_1");
  });
});

import { afterEach, describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleAdminCommand } from "../src/bot/admin.ts";
import { loadBotConfig, loadBotKnobs } from "../src/bot/config.ts";
import { createBotRuntime, recentContextNote, shardText, splitContext } from "../src/bot/core.ts";
import { createDiscordAdapter } from "../src/bot/discord.ts";
import { BotStateStore } from "../src/bot/store.ts";
import { keyHash } from "../src/auth/users.ts";
import { workspaceForLinkedUser } from "../src/bot/images.ts";
import { describeChat } from "../src/bot/tools.ts";
import type { BotAdapter, BotConfig, BotMessage, BotSend } from "../src/bot/types.ts";

const dirs: string[] = [];

async function tempStateFile(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "assistant-bot-"));
  dirs.push(dir);
  return join(dir, "state.json");
}

async function tempWorkspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "assistant-bot-ws-"));
  dirs.push(dir);
  return dir;
}

async function tempConfig(overrides: Partial<BotConfig> = {}): Promise<BotConfig> {
  return {
    mode: "discord",
    token: "token",
    agent: "default",
    apiUrl: "http://agent.test",
    apiKey: "bot-key-0123456789",
    historyLimit: 5,
    ownerId: "owner1",
    commandPrefix: "!",
    contextHours: 24,
    workspaceRoot: await tempWorkspace(),
    stateFile: await tempStateFile(),
    agentDir: await tempWorkspace(),
    ...overrides,
  };
}

/** Adds a createThread fake so thread-mode tests can assert the destination chat. */
function withThreads(fake: FakeAdapter): FakeAdapter & { threads: { chatId: string; name: string; messageId: string }[] } {
  const threads: { chatId: string; name: string; messageId: string }[] = [];
  fake.adapter.createThread = async (chatId, name, messageId) => {
    threads.push({ chatId, name, messageId });
    return `thread-${threads.length}`;
  };
  return { ...fake, threads };
}

function message(overrides: Partial<BotMessage> = {}): BotMessage {
  return {
    id: "m1",
    chatId: "c1",
    authorId: "u1",
    authorName: "alice",
    text: "hello",
    timestamp: 1,
    mentionsBot: true,
    ...overrides,
  };
}

interface FakeAdapter {
  adapter: BotAdapter;
  sent: { chatId: string; message: BotSend }[];
  edits: { chatId: string; id: string; text: string }[];
  reactions: { chatId: string; id: string; emoji: string; remove: boolean }[];
  typings: string[];
  inject: (message: BotMessage) => void;
  waitForSends: (count: number) => Promise<void>;
}

/** Fake adapter recording sends/edits and exposing a way to inject inbound messages. */
function fakeAdapter(history: BotMessage[] = [], lookup: BotMessage[] = []): FakeAdapter {
  const sent: { chatId: string; message: BotSend }[] = [];
  const edits: { chatId: string; id: string; text: string }[] = [];
  const reactions: { chatId: string; id: string; emoji: string; remove: boolean }[] = [];
  const typings: string[] = [];
  let onMessage: ((message: BotMessage) => void) | null = null;
  const sendWaiters: { count: number; resolve: () => void }[] = [];
  const adapter: BotAdapter = {
    mode: "discord",
    maxMessageLength: 2_000,
    async start(callback) {
      onMessage = callback;
    },
    async stop() {},
    async send(chatId, msg) {
      sent.push({ chatId, message: msg });
      for (const waiter of sendWaiters.splice(0)) {
        if (sent.length >= waiter.count) waiter.resolve();
        else sendWaiters.push(waiter);
      }
      return `sent-${sent.length}`;
    },
    async history() {
      return history;
    },
    async message(_chatId, messageId) {
      return lookup.find((entry) => entry.id === messageId) ?? null;
    },
    async edit(chatId, id, text) {
      edits.push({ chatId, id, text });
      return true;
    },
    async react(chatId, id, emoji, remove = false) {
      reactions.push({ chatId, id, emoji, remove });
      return true;
    },
    async typing(chatId) {
      typings.push(chatId);
      return true;
    },
  };
  const waitForSends = (count: number): Promise<void> => {
    if (sent.length >= count) return Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    sendWaiters.push({ count, resolve });
    return promise;
  };
  return { adapter, sent, edits, reactions, typings, inject: (msg) => onMessage?.(msg), waitForSends };
}

interface ScriptedResponse {
  id: string;
  output: unknown[];
}

interface AgentStub {
  requests: Record<string, unknown>[];
  headers: Record<string, string>[];
  waitForRequests: (count: number) => Promise<void>;
}

/** Stubs fetch to return scripted agent responses, recording request bodies. */
function stubAgent(responses: ScriptedResponse[]): AgentStub {
  const requests: Record<string, unknown>[] = [];
  const headers: Record<string, string>[] = [];
  const waiters: { count: number; resolve: () => void }[] = [];
  let index = 0;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
    headers.push({ ...(init?.headers as Record<string, string> | undefined) });
    for (const waiter of waiters.splice(0)) {
      if (requests.length >= waiter.count) waiter.resolve();
      else waiters.push(waiter);
    }
    const response = responses[Math.min(index++, responses.length - 1)];
    return new Response(JSON.stringify(response), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const waitForRequests = (count: number): Promise<void> => {
    if (requests.length >= count) return Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    waiters.push({ count, resolve });
    return promise;
  };
  return { requests, headers, waitForRequests };
}

function decide(action: string, extra: Record<string, unknown> = {}): unknown[] {
  return [
    {
      id: "fc1",
      type: "function_call",
      call_id: `call_${action}`,
      name: "bot_decide",
      arguments: JSON.stringify({ action, ...extra }),
    },
  ];
}

const originalFetch = globalThis.fetch;
afterEach(async () => {
  globalThis.fetch = originalFetch;
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("bot runtime", () => {
  it("decides to reply and posts the reply to the chat", async () => {
    const cfg = await tempConfig();
    const stub = stubAgent([{ id: "resp_1", output: decide("reply", { text: "hi alice" }) }]);
    const fake = fakeAdapter([message({ id: "m0", text: "older" })]);
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message());
    await fake.waitForSends(1);

    expect(fake.sent[0]?.chatId).toBe("c1");
    expect(fake.sent[0]?.message).toEqual({ text: "hi alice", replyTo: "m1" });
    const prompt = stub.requests[0]?.input as { content: string }[];
    expect(prompt[0]?.content).toContain("hello");
    expect(prompt[0]?.content).toContain("older");
    const tools = stub.requests[0]?.tools as { function: { name: string } }[];
    expect(tools.map((tool) => tool.function.name)).toContain("bot_history");
    expect(tools.map((tool) => tool.function.name)).toContain("bot_decide");
    await runtime.stop();
  });

  it("ignores messages that do not mention the bot", async () => {
    const cfg = await tempConfig();
    const stub = stubAgent([{ id: "resp_1", output: decide("reply", { text: "nope" }) }]);
    const fake = fakeAdapter();
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message({ mentionsBot: false }));
    // A DM is always addressed; its send proves the earlier message never ran a turn.
    fake.inject(message({ id: "m2", chatId: "dm1", isDm: true }));
    await fake.waitForSends(1);
    expect(stub.requests).toHaveLength(1);
    expect(fake.sent.map((entry) => entry.chatId)).toEqual(["dm1"]);
    await runtime.stop();
  });

  it("answers group DMs only when mentioned", async () => {
    const cfg = await tempConfig();
    stubAgent([{ id: "resp_1", output: decide("reply", { text: "gm" }) }]);
    const fake = fakeAdapter();
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message({ id: "g1", chatId: "gdm", isGroupDm: true, mentionsBot: false }));
    fake.inject(message({ id: "g2", chatId: "gdm", isGroupDm: true, mentionsBot: true, text: "ping" }));
    await fake.waitForSends(1);
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]?.message.replyTo).toBe("g2");
    await runtime.stop();
  });

  it("keeps working when the agent decides continue, showing only its note", async () => {
    const cfg = await tempConfig();
    stubAgent([
      { id: "resp_1", output: decide("continue", { note: "checking logs" }) },
      { id: "resp_2", output: decide("reply", { text: "found it" }) },
    ]);
    const fake = fakeAdapter();
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message());
    await fake.waitForSends(2);

    expect(fake.sent[0]?.message.text).toBe("checking logs");
    expect(fake.sent[1]?.message.text).toBe("found it");
    await runtime.stop();
  });

  it("continues the chat's previous response on the next turn", async () => {
    const cfg = await tempConfig();
    // A linked user keeps a persisted conversation chain.
    new BotStateStore(cfg.stateFile).link("u1", "alice");
    const stub = stubAgent([
      { id: "resp_1", output: decide("reply", { text: "first" }) },
      { id: "resp_2", output: decide("reply", { text: "second" }) },
    ]);
    const fake = fakeAdapter();
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message({ id: "m1", text: "one" }));
    await fake.waitForSends(1);
    fake.inject(message({ id: "m2", text: "two" }));
    await fake.waitForSends(2);

    expect(stub.requests[0]?.previous_response_id).toBeUndefined();
    expect(stub.requests[1]?.previous_response_id).toBe("resp_1");
    await runtime.stop();
  });

  it("keeps separate chats on separate conversations and shares a key across chats", async () => {
    const cfg = await tempConfig();
    new BotStateStore(cfg.stateFile).link("u1", "alice");
    new BotStateStore(cfg.stateFile).link("owner1", "alice");
    const stub = stubAgent(
      [1, 2, 3, 4, 5].map((n) => ({ id: `resp_${n}`, output: decide("reply", { text: "ok" }) })),
    );
    const fake = fakeAdapter();
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message({ id: "m1", chatId: "c1" }));
    await fake.waitForSends(1);
    // Another channel starts fresh: no previous_response_id from c1.
    fake.inject(message({ id: "m2", chatId: "c2" }));
    await fake.waitForSends(2);
    expect(stub.requests[1]?.previous_response_id).toBeUndefined();

    // An owner command makes c1 and c2 share a conversation key.
    fake.inject(message({ id: "m3", chatId: "c1", authorId: "owner1", text: "!conv shared-key" }));
    await fake.waitForSends(3);
    fake.inject(message({ id: "m4", chatId: "c2", authorId: "owner1", text: "!conv shared-key" }));
    await fake.waitForSends(4);
    const store = new BotStateStore(cfg.stateFile);
    expect(store.chat("c1").conversationKey).toBe("shared-key");
    expect(store.chat("c2").conversationKey).toBe("shared-key");
    // The next message in c2 now continues the conversation chain shared by both chats.
    // c1's last response was resp_1, so c2's turn chains onto it.
    fake.inject(message({ id: "m5", chatId: "c2", text: "follow up" }));
    await fake.waitForSends(5);
    expect(stub.requests[stub.requests.length - 1]?.previous_response_id).toBe("resp_1");
    await runtime.stop();
  });

  it("executes bot_history inline for the agent", async () => {
    const cfg = await tempConfig();
    new BotStateStore(cfg.stateFile).link("u1", "alice");
    const requests: Record<string, unknown>[] = [];
    let round = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      requests.push(body);
      round++;
      const output =
        round === 1
          ? [
              {
                id: "fc1",
                type: "function_call",
                call_id: "call_history",
                name: "bot_history",
                arguments: JSON.stringify({ chat_id: "c1", limit: 3 }),
              },
            ]
          : decide("reply", { text: "done" });
      return new Response(JSON.stringify({ id: `resp_${round}`, output }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const fake = fakeAdapter([message({ id: "m0", text: "an earlier line" })]);
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message());
    await fake.waitForSends(1);

    expect(fake.sent[0]?.message.text).toBe("done");
    expect(requests[1]?.previous_response_id).toBe("resp_1");
    const input = requests[1]?.input as { type?: string; output?: string }[];
    const toolOutput = input.find((item) => item.type === "function_call_output");
    expect(toolOutput?.output).toContain("an earlier line");
    await runtime.stop();
  });

  it("forwards bot_send attachments to the adapter", async () => {
    const cfg = await tempConfig();
    let round = 0;
    globalThis.fetch = (async (): Promise<Response> => {
      round++;
      const output =
        round === 1
          ? [
              {
                id: "fc1",
                type: "function_call",
                call_id: "call_send",
                name: "bot_send",
                arguments: JSON.stringify({
                  chat_id: "c1",
                  text: "report",
                  attachments: [{ filename: "out.txt", text: "file body" }],
                }),
              },
            ]
          : decide("reply", { text: "sent" });
      return new Response(JSON.stringify({ id: `resp_${round}`, output }), { status: 200 });
    }) as unknown as typeof fetch;

    const fake = fakeAdapter();
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message());
    await fake.waitForSends(2);

    expect(fake.sent[0]?.message.text).toBe("report");
    expect(fake.sent[0]?.message.attachments).toEqual([{ filename: "out.txt", text: "file body" }]);
    await runtime.stop();
  });

  it("steers the active turn with same-chat messages instead of starting a second turn", async () => {
    const cfg = await tempConfig();
    const requests: Record<string, unknown>[] = [];
    const { promise: releaseFirst, resolve: release } = Promise.withResolvers<void>();
    let round = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      requests.push(body);
      round++;
      if (round === 1) {
        await releaseFirst;
        return new Response(JSON.stringify({ id: "resp_1", output: decide("continue", { note: "working" }) }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ id: `resp_${round}`, output: decide("reply", { text: "steered ok" }) }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const fake = fakeAdapter();
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message({ id: "m1", text: "first" }));
    while (requests.length === 0) await Promise.resolve();
    fake.inject(message({ id: "m2", text: "actually do X instead" }));
    release();
    await fake.waitForSends(2);

    expect(requests).toHaveLength(2);
    const input = requests[1]?.input as { content?: string }[];
    expect(input.some((item) => item.content?.includes("actually do X instead"))).toBe(true);
    expect(fake.sent.map((entry) => entry.message.text)).toContain("steered ok");
    await runtime.stop();
  });

  it("enforces the allowlist when set", async () => {
    const cfg = await tempConfig();
    const store = new BotStateStore(cfg.stateFile);
    store.allowUser("u1", "g1");
    const stub = stubAgent([{ id: "resp_1", output: decide("reply", { text: "allowed" }) }]);
    const fake = fakeAdapter();
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    // alice is allowed only in guild g1.
    fake.inject(message({ id: "m1", guildId: "other", mentionsBot: true }));
    // bob is not on the allowlist anywhere.
    fake.inject(message({ id: "m2", authorId: "bob", guildId: "g1", mentionsBot: true }));
    fake.inject(message({ id: "m3", guildId: "g1", mentionsBot: true }));
    await fake.waitForSends(1);
    expect(stub.requests).toHaveLength(1);
    expect(fake.sent.map((entry) => entry.message.text)).toEqual(["allowed"]);
    await runtime.stop();
  });

  it("handles admin commands without reaching the agent", async () => {
    const cfg = await tempConfig({ ownerId: "owner1" });
    const stub = stubAgent([{ id: "resp_1", output: decide("reply", { text: "should not happen" }) }]);
    const fake = fakeAdapter();
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message({ id: "m1", authorId: "owner1", text: "!allow u9 g7", mentionsBot: false }));
    await fake.waitForSends(1);
    fake.inject(message({ id: "m2", authorId: "u1", text: "!allow u9", mentionsBot: false }));
    await fake.waitForSends(2);
    fake.inject(message({ id: "m3", authorId: "u1", text: "!whoami", mentionsBot: false }));
    await fake.waitForSends(3);

    expect(stub.requests).toHaveLength(0);
    expect(fake.sent[0]?.message.text).toContain("g7");
    expect(fake.sent[1]?.message.text).toContain("Only the bot owner");
    expect(fake.sent[2]?.message.text).toContain("u1");
    await runtime.stop();
  });

  it("does nothing when the agent decides ignore", async () => {
    const cfg = await tempConfig();
    const stub = stubAgent([{ id: "resp_1", output: decide("ignore") }]);
    const fake = fakeAdapter();
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message({ id: "m1" }));
    await stub.waitForRequests(1);
    fake.inject(message({ id: "m2", text: "queued" }));
    await stub.waitForRequests(2);
    expect(fake.sent).toHaveLength(0);
    await runtime.stop();
  });
});

describe("status reactions", () => {
  /** Polls until `predicate` holds; the turn cleanup runs just after the reply. */
  async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error("waitFor timeout");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  it("reacts 👀 while working and clears it on success", async () => {
    const cfg = await tempConfig();
    stubAgent([{ id: "resp_1", output: decide("reply", { text: "ok" }) }]);
    const fake = fakeAdapter();
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message({ id: "m1" }));
    await fake.waitForSends(1);
    await waitFor(() => fake.reactions.some((entry) => entry.remove));

    expect(fake.reactions.map((entry) => `${entry.emoji}:${entry.remove}`)).toEqual(["👀:false", "👀:true"]);
    expect(fake.reactions.every((entry) => entry.id === "m1")).toBe(true);
    await runtime.stop();
  });

  it("swaps to ❌ when the turn fails", async () => {
    const cfg = await tempConfig();
    globalThis.fetch = (async () => new Response("boom", { status: 500 })) as unknown as typeof fetch;
    const fake = fakeAdapter();
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message({ id: "m1" }));
    await waitFor(() => fake.reactions.some((entry) => entry.emoji === "❌"));
    expect(fake.reactions.map((entry) => `${entry.emoji}:${entry.remove}`)).toEqual([
      "👀:false",
      "👀:true",
      "❌:false",
    ]);
    await runtime.stop();
  });

  it("skips reactions when the adapter does not support them", async () => {
    const cfg = await tempConfig();
    stubAgent([{ id: "resp_1", output: decide("reply", { text: "ok" }) }]);
    const fake = fakeAdapter();
    const adapter = { ...fake.adapter, react: undefined };
    const runtime = createBotRuntime(cfg, adapter as BotAdapter);
    await runtime.start();
    fake.inject(message({ id: "m1" }));
    await waitFor(() => fake.sent.length === 1);
    expect(fake.sent).toHaveLength(1);
    expect(fake.reactions).toHaveLength(0);
    await runtime.stop();
  });
});

describe("queued follow-ups", () => {
  it("merges messages that arrived mid-turn into one follow-up prompt", async () => {
    const cfg = await tempConfig();
    const requests: Record<string, unknown>[] = [];
    const { promise: releaseFirst, resolve: release } = Promise.withResolvers<void>();
    let round = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      round++;
      if (round === 1) {
        await releaseFirst;
        return new Response(JSON.stringify({ id: "resp_1", output: decide("reply", { text: "first" }) }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ id: `resp_${round}`, output: decide("reply", { text: "together" }) }), {
        status: 200,
      });
    }) as typeof fetch;

    const fake = fakeAdapter();
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message({ id: "m1", text: "first question" }));
    while (requests.length === 0) await Promise.resolve();
    fake.inject(message({ id: "m2", text: "second question" }));
    fake.inject(message({ id: "m3", text: "third question" }));
    release();
    await fake.waitForSends(2);

    // One follow-up turn for both queued messages, not one turn each.
    expect(requests).toHaveLength(2);
    const prompt = String((requests[1]?.input as { content: string }[])[0]?.content);
    expect(prompt).toContain("second question");
    expect(prompt).toContain("third question");
    // The newest message is the trigger, so the reply threads under it.
    expect(fake.sent[1]?.message.replyTo).toBe("m3");
    await runtime.stop();
  });
});

describe("message replay", () => {
  it("ignores a message id that already ran a turn", async () => {
    const cfg = await tempConfig();
    const stub = stubAgent([{ id: "resp_1", output: decide("reply", { text: "once" }) }]);
    const fake = fakeAdapter();
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message({ id: "m1" }));
    await fake.waitForSends(1);
    // The same message arriving again after a gateway resume must not re-run.
    fake.inject(message({ id: "m1" }));
    fake.inject(message({ id: "m2", text: "new" }));
    await fake.waitForSends(2);

    expect(stub.requests).toHaveLength(2);
    expect(fake.sent).toHaveLength(2);
    await runtime.stop();
  });
});

describe("typing indicator", () => {
  it("stays quiet until wrapup, then pings the chat and stops with the turn", async () => {
    const cfg = await tempConfig();
    stubAgent([
      { id: "resp_1", output: decide("continue", { note: "digging" }) },
      { id: "resp_2", output: decide("wrapup") },
      { id: "resp_3", output: decide("reply", { text: "here it is" }) },
    ]);
    const fake = fakeAdapter();
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message({ id: "m1" }));
    await fake.waitForSends(2);

    expect(fake.sent.map((entry) => entry.message.text)).toEqual(["digging", "here it is"]);
    // One ping for the wrap-up round, none while merely working.
    expect(fake.typings).toEqual(["c1"]);
    await runtime.stop();
  });

  it("never pings when the agent just answers", async () => {
    const cfg = await tempConfig();
    stubAgent([{ id: "resp_1", output: decide("reply", { text: "straight answer" }) }]);
    const fake = fakeAdapter();
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message({ id: "m1" }));
    await fake.waitForSends(1);

    expect(fake.typings).toHaveLength(0);
    await runtime.stop();
  });

  it("survives an adapter without typing support", async () => {
    const cfg = await tempConfig();
    stubAgent([
      { id: "resp_1", output: decide("wrapup") },
      { id: "resp_2", output: decide("reply", { text: "still works" }) },
    ]);
    const fake = fakeAdapter();
    const adapter = { ...fake.adapter, typing: undefined };
    const runtime = createBotRuntime(cfg, adapter as BotAdapter);
    await runtime.start();
    fake.inject(message({ id: "m1" }));
    await fake.waitForSends(1);

    expect(fake.sent[0]?.message.text).toBe("still works");
    await runtime.stop();
  });
});

describe("reply context", () => {
  it("injects a replied-to message found in history", async () => {
    const cfg = await tempConfig();
    const stub = stubAgent([{ id: "resp_1", output: decide("reply", { text: "yes, true" }) }]);
    const fake = fakeAdapter([message({ id: "m0", text: "the sky is green", authorName: "bob" })]);
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message({ id: "m1", text: "can you check if this is true?", replyToMessageId: "m0" }));
    await fake.waitForSends(1);

    const prompt = String((stub.requests[0]?.input as { content: unknown }[])[0]?.content);
    expect(prompt).toContain("[replied-to message m0] bob");
    expect(prompt).toContain("the sky is green");
    await runtime.stop();
  });

  it("falls back to the adapter lookup when the reply target is not in history", async () => {
    const cfg = await tempConfig();
    const stub = stubAgent([{ id: "resp_1", output: decide("reply", { text: "ok" }) }]);
    const fake = fakeAdapter([], [message({ id: "old", text: "very old message", authorName: "carol" })]);
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message({ id: "m1", text: "is this right?", replyToMessageId: "old" }));
    await fake.waitForSends(1);

    const prompt = String((stub.requests[0]?.input as { content: unknown }[])[0]?.content);
    expect(prompt).toContain("[replied-to message old] carol");
    expect(prompt).toContain("very old message");
    await runtime.stop();
  });

  it("notes unresolvable reply targets without failing the turn", async () => {
    const cfg = await tempConfig();
    const stub = stubAgent([{ id: "resp_1", output: decide("reply", { text: "ok" }) }]);
    const fake = fakeAdapter();
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message({ id: "m1", text: "?", replyToMessageId: "missing" }));
    await fake.waitForSends(1);

    const prompt = String((stub.requests[0]?.input as { content: unknown }[])[0]?.content);
    expect(prompt).toContain("[replied-to message missing] could not be fetched");
    await runtime.stop();
  });
});

describe("vision", () => {
  // 1x1 red PNG, small enough to inline in a test.
  const PNG_BASE64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

  it("stores an attached image in the workspace and inlines it in the prompt", async () => {
    const cfg = await tempConfig();
    const stub = stubAgent([{ id: "resp_1", output: decide("reply", { text: "nice cat" }) }]);
    const fake = fakeAdapter();
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(
      message({
        id: "m1",
        text: "what is this?",
        attachments: [{ filename: "cat.png", mimeType: "image/png", base64: PNG_BASE64 }],
      }),
    );
    await fake.waitForSends(1);

    const input = stub.requests[0]?.input as { content: unknown }[];
    const parts = input[0]?.content as { type: string; text?: string; image_url?: string }[];
    const textPart = parts.find((part) => part.type === "input_text");
    const imagePart = parts.find((part) => part.type === "input_image");
    expect(textPart?.text).toContain("what is this?");
    expect(textPart?.text).toContain("bot-images/c1/m1-0.jpg");
    expect(imagePart?.image_url).toStartWith("data:image/jpeg;base64,");

    // The compressed image is on disk in the agent's workspace.
    const stored = join(cfg.workspaceRoot, "bot-images", "c1", "m1-0.jpg");
    const info = await stat(stored);
    expect(info.size).toBeGreaterThan(0);
    await runtime.stop();
  });

  it("mentions recent messages that carry images without inlining them", async () => {
    const cfg = await tempConfig();
    const stub = stubAgent([{ id: "resp_1", output: decide("reply", { text: "ok" }) }]);
    const fake = fakeAdapter([
      message({
        id: "m0",
        text: "earlier",
        timestamp: Date.now() - 60_000,
        attachments: [{ filename: "a.png", mimeType: "image/png", base64: PNG_BASE64 }],
      }),
    ]);
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message({ id: "m1", text: "see that?" }));
    await fake.waitForSends(1);

    const input = stub.requests[0]?.input as { content: unknown }[];
    expect(typeof input[0]?.content).toBe("string");
    expect(String(input[0]?.content)).toContain("recent message(s) in this channel carry images");
    await runtime.stop();
  });

  it("saves a non-image attachment into the workspace and names it in the prompt", async () => {
    const cfg = await tempConfig();
    const stub = stubAgent([{ id: "resp_1", output: decide("reply", { text: "got the log" }) }]);
    const fake = fakeAdapter();
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(
      message({
        id: "m1",
        text: "what is wrong here?",
        attachments: [{ filename: "error.log", mimeType: "text/plain", text: "line one\nline two" }],
      }),
    );
    await fake.waitForSends(1);

    const prompt = String((stub.requests[0]?.input as { content: unknown }[])[0]?.content);
    expect(prompt).toContain("bot-files/c1/m1-0-error.log");
    const stored = await Bun.file(join(cfg.workspaceRoot, "bot-files/c1/m1-0-error.log")).text();
    expect(stored).toBe("line one\nline two");
    await runtime.stop();
  });

  it("reports workspace paths for images in bot_history", async () => {
    const cfg = await tempConfig();
    const requests: Record<string, unknown>[] = [];
    let round = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit): Promise<Response> => {
      requests.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      round++;
      const output =
        round === 1
          ? [
              {
                id: "fc1",
                type: "function_call",
                call_id: "call_history",
                name: "bot_history",
                arguments: JSON.stringify({ chat_id: "c1", limit: 5 }),
              },
            ]
          : decide("reply", { text: "seen" });
      return new Response(JSON.stringify({ id: `resp_${round}`, output }), { status: 200 });
    }) as unknown as typeof fetch;

    const fake = fakeAdapter([
      message({
        id: "m0",
        text: "old image",
        attachments: [{ filename: "a.png", mimeType: "image/png", base64: PNG_BASE64 }],
      }),
    ]);
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message({ id: "m1", text: "show me" }));
    await fake.waitForSends(1);

    const toolOutput = (requests[1]?.input as { type?: string; output?: string }[]).find(
      (item) => item.type === "function_call_output",
    );
    expect(toolOutput?.output).toContain("bot-images/c1/m0-0.jpg");
    await runtime.stop();
  });
});

describe("hybrid context", () => {
  const now = Date.parse("2026-12-30T12:00:00Z");

  function aged(hoursAgo: number, id: string): BotMessage {
    return message({ id, text: `at ${hoursAgo}h`, timestamp: now - hoursAgo * 3_600_000 });
  }

  it("splits into the time window and the last n messages", () => {
    const history = [aged(48, "a"), aged(30, "b"), aged(20, "c"), aged(5, "d"), aged(1, "e")];
    const context = splitContext(history, now, 24, 3);
    // 24h window excludes messages older than 24 hours.
    expect(context.window.map((m) => m.id)).toEqual(["c", "d", "e"]);
    // Last 3 messages are the most recent ones regardless of the window.
    expect(context.recent.map((m) => m.id)).toEqual(["c", "d", "e"]);
    const older = splitContext(history, now, 24, 2);
    expect(older.recent.map((m) => m.id)).toEqual(["d", "e"]);
  });

  it("writes an explicitly non-authoritative context note", () => {
    const note = recentContextNote([aged(3, "x"), aged(2, "y")]);
    expect(note).toContain("may or may not be relevant");
    expect(note).toContain("at 3h");
    expect(note).toContain("at 2h");
    expect(recentContextNote([])).toBe("");
  });

  it("sends the 24h window and the last-20 note in the channel prompt", async () => {
    const cfg = await tempConfig();
    const stub = stubAgent([{ id: "resp_1", output: decide("reply", { text: "ok" }) }]);
    const now = Date.now();
    const history = [
      message({ id: "old", text: "a month ago", timestamp: now - 30 * 86_400_000 }),
      message({ id: "recent", text: "two hours ago", timestamp: now - 2 * 3_600_000 }),
    ];
    const fake = fakeAdapter(history);
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message({ id: "m1", text: "what changed?" }));
    await fake.waitForSends(1);

    const prompt = String((stub.requests[0]?.input as { content: string }[])[0]?.content);
    expect(prompt).toContain("last 24h");
    expect(prompt).toContain("two hours ago");
    // The month-old message is outside the 24h window but still in the last-20 note.
    expect(prompt).toContain("may or may not be relevant");
    expect(prompt).toContain("a month ago");
    await runtime.stop();
  });

  it("caps the transcript at the character budget, dropping the oldest lines", () => {
    const messages = [1, 2, 3, 4].map((n) => message({ id: `m${n}`, text: `line-${n}` }));
    const full = describeChat(messages, 10_000);
    expect(full).toBe("alice: line-1\nalice: line-2\nalice: line-3\nalice: line-4");
    // Two lines fit (13 chars each + newline): the newest two survive.
    const capped = describeChat(messages, 30);
    expect(capped).toContain("line-4");
    expect(capped).toContain("line-3");
    expect(capped).not.toContain("line-1");
    expect(capped).toContain("2 earlier message(s) omitted");
  });

  it("sends a window message once, not again in the recent note", async () => {
    const cfg = await tempConfig();
    const stub = stubAgent([{ id: "resp_1", output: decide("reply", { text: "ok" }) }]);
    const now = Date.now();
    const fake = fakeAdapter([message({ id: "m0", text: "unique-marker", timestamp: now - 60_000 })]);
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message({ id: "m1", text: "what was said?" }));
    await fake.waitForSends(1);

    const prompt = String((stub.requests[0]?.input as { content: string }[])[0]?.content);
    expect(prompt.split("unique-marker")).toHaveLength(2);
    // Inside the window, so no separate non-authoritative note is sent.
    expect(prompt).not.toContain("may or may not be relevant");
    await runtime.stop();
  });

  it("uses a temp chat (store=false) for whitelisted but unmapped users", async () => {
    const cfg = await tempConfig();
    const stub = stubAgent([{ id: "resp_1", output: decide("reply", { text: "ok" }) }]);
    const fake = fakeAdapter();
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message({ id: "m1", authorId: "u1", text: "hi" }));
    await fake.waitForSends(1);
    expect(stub.requests[0]?.store).toBe(false);

    // A subsequent turn does not chain onto an unpersisted response.
    fake.inject(message({ id: "m2", authorId: "u1", text: "again" }));
    await fake.waitForSends(2);
    expect(stub.requests[1]?.previous_response_id).toBeUndefined();
    expect(new BotStateStore(cfg.stateFile).lastResponse("c1", "bot")).toBeNull();
    await runtime.stop();
  });

  it("persists turns for mapped users", async () => {
    const cfg = await tempConfig();
    new BotStateStore(cfg.stateFile).link("u1", "alice");
    const stub = stubAgent([{ id: "resp_1", output: decide("reply", { text: "ok" }) }]);
    const fake = fakeAdapter();
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message({ id: "m1", authorId: "u1", text: "hi" }));
    await fake.waitForSends(1);
    expect(stub.requests[0]?.store).toBe(true);
    expect(new BotStateStore(cfg.stateFile).lastResponse("c1", "alice")).toBe("resp_1");
    await runtime.stop();
  });
});

describe("message sharding", () => {
  it("leaves short text untouched", () => {
    expect(shardText("hello world", 20)).toEqual(["hello world"]);
  });

  it("splits on word boundaries and never exceeds the limit", () => {
    const text = Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ");
    const shards = shardText(text, 50);
    expect(shards.length).toBeGreaterThan(1);
    for (const shard of shards) expect(Array.from(shard).length).toBeLessThanOrEqual(50);
    // No word is cut: rejoining the shards reproduces the original words.
    expect(shards.join(" ").replace(/\s+/g, " ")).toBe(text.replace(/\s+/g, " "));
  });

  it("preserves newlines and splits an over-long word on code points", () => {
    const text = `first line\nsecond line\n${"x".repeat(120)}`;
    const shards = shardText(text, 40);
    expect(shards.every((shard) => Array.from(shard).length <= 40)).toBe(true);
    expect(shards.join("")).toContain("first line");
    expect(shards.join("")).toContain("second line");
  });

  it("posts shards sequentially, replying and attaching once", async () => {
    const cfg = await tempConfig();
    const longText = Array.from({ length: 500 }, (_, i) => `chunk${i}`).join(" ");
    stubAgent([{ id: "resp_1", output: decide("reply", { text: longText }) }]);
    const fake = fakeAdapter();
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message({ id: "m1" }));
    await fake.waitForSends(2);

    // Multiple sequential shards, all within the platform limit.
    expect(fake.sent.length).toBeGreaterThan(1);
    for (const entry of fake.sent) expect(Array.from(entry.message.text).length).toBeLessThanOrEqual(2_000);
    // Only the first shard replies to the triggering message.
    expect(fake.sent[0]?.message.replyTo).toBe("m1");
    expect(fake.sent.slice(1).every((entry) => entry.message.replyTo === undefined)).toBe(true);
    await runtime.stop();
  });
});

describe("conversation chain identity scoping", () => {
  it("does not continue another user's chain in the same chat", async () => {
    const cfg = await tempConfig();
    const store = new BotStateStore(cfg.stateFile);
    store.link("u1", "alice");
    store.link("u2", "bob");
    store.setLastResponse("c1", "alice", "resp_alice");
    const stub = stubAgent([{ id: "resp_bob", output: decide("reply", { text: "ok" }) }]);
    const fake = fakeAdapter();
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message({ id: "m1", authorId: "u2", chatId: "c1" }));
    await fake.waitForSends(1);

    // bob must not inherit the chain alice minted under her own user hash.
    expect(stub.requests[0]?.previous_response_id).toBeUndefined();
    expect(stub.headers[0]?.["x-pi-bot-user"]).toBe("bob");
    await runtime.stop();
  });

  it("drops a stale chain and retries once on 404", async () => {
    const cfg = await tempConfig();
    const store = new BotStateStore(cfg.stateFile);
    store.link("u1", "Ray");
    // Left over from before identity scoping, or from a reset server database.
    store.setLastResponse("c1", "Ray", "resp_stale");
    const requests: Record<string, unknown>[] = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      requests.push(body);
      if (body.previous_response_id === "resp_stale") {
        return new Response(
          JSON.stringify({ error: { message: 'Unknown previous_response_id "resp_stale"', code: "not_found" } }),
          { status: 404 },
        );
      }
      return new Response(JSON.stringify({ id: "resp_fresh", output: decide("reply", { text: "recovered" }) }), {
        status: 200,
      });
    }) as unknown as typeof fetch;

    const fake = fakeAdapter();
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message({ id: "m1", authorId: "u1", chatId: "c1" }));
    await fake.waitForSends(1);

    expect(requests).toHaveLength(2);
    expect(requests[0]?.previous_response_id).toBe("resp_stale");
    expect(requests[1]?.previous_response_id).toBeUndefined();
    expect(fake.sent[0]?.message.text).toBe("recovered");
    // The stale id was replaced with the fresh one on disk.
    expect(new BotStateStore(cfg.stateFile).lastResponse("c1", "Ray")).toBe("resp_fresh");
    await runtime.stop();
  });
});

describe("configurable command prefix", () => {
  it("uses the configured prefix for commands and ignores the default", async () => {
    const cfg = await tempConfig({ ownerId: "owner1", commandPrefix: "?" });
    const store = new BotStateStore(cfg.stateFile);
    const result = handleAdminCommand({
      message: message({ authorId: "owner1", text: "?whoami" }),
      config: cfg,
      store,
    });
    expect(result.handled).toBe(true);
    expect(result.reply).toContain("owner1");
    // A message starting with the old default prefix is ordinary text now.
    const plain = handleAdminCommand({
      message: message({ authorId: "owner1", text: "!whoami" }),
      config: cfg,
      store,
    });
    expect(plain.handled).toBe(false);
  });

  it("routes commands through the runtime with the configured prefix", async () => {
    const cfg = await tempConfig({ ownerId: "owner1", commandPrefix: "/" });
    const stub = stubAgent([{ id: "resp_1", output: decide("reply", { text: "nope" }) }]);
    const fake = fakeAdapter();
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message({ authorId: "owner1", text: "/help", mentionsBot: false }));
    await fake.waitForSends(1);
    expect(stub.requests).toHaveLength(0);
    expect(fake.sent[0]?.message.text).toContain("Bot commands");
    await runtime.stop();
  });
});

describe("bot state store", () => {
  it("persists links, allowlists and conversation keys across instances", async () => {
    const file = await tempStateFile();
    const store = new BotStateStore(file);
    store.link("u1", "alice");
    store.allowUser("u1");
    store.allowUser("u2", "g1");
    store.setConversationKey("c1", "shared");
    store.setLastResponse("shared", "alice", "resp_1");

    const reopened = new BotStateStore(file);
    expect(reopened.linkedUser("u1")).toBe("alice");
    expect(reopened.isAllowed("u1")).toBe(true);
    expect(reopened.isAllowed("u2")).toBe(false);
    expect(reopened.isAllowed("u2", "g1")).toBe(true);
    expect(reopened.chat("c1").conversationKey).toBe("shared");
    expect(reopened.lastResponse("shared", "alice")).toBe("resp_1");
    expect(reopened.denyUser("u1")).toBe(true);
    expect(reopened.unlink("u1")).toBe(true);
  });

  it("allows everyone when the allowlist is empty", async () => {
    const store = new BotStateStore(await tempStateFile());
    expect(store.isAllowed("anyone")).toBe(true);
    expect(store.isAllowed("anyone", "anyguild")).toBe(true);
  });

  it("shares a conversation chain across chats with the same key", async () => {
    const store = new BotStateStore(await tempStateFile());
    store.setConversationKey("c1", "shared");
    store.setConversationKey("c2", "shared");
    store.setLastResponse("shared", "alice", "resp_9");
    // Both chats point at the same conversation, so they share its chain.
    expect(store.chat("c1").conversationKey).toBe("shared");
    expect(store.chat("c2").conversationKey).toBe("shared");
    expect(store.lastResponse("shared", "alice")).toBe("resp_9");
    // Another identity in the same conversation does not inherit alice's chain.
    expect(store.lastResponse("shared", "bob")).toBeNull();
  });
});

describe("admin commands", () => {
  it("lets the owner link a platform user to a pi user", async () => {
    const store = new BotStateStore(await tempStateFile());
    const reply = handleAdminCommand({
      message: message({ authorId: "owner1", text: "!link 12345 alice" }),
      config: { ownerId: "owner1" },
      store,
    });
    expect(reply.handled).toBe(true);
    expect(reply.reply).toContain("alice");
    expect(store.linkedUser("12345")).toBe("alice");
  });

  it("rejects disallowed self-links and non-owner changes", async () => {
    const store = new BotStateStore(await tempStateFile());
    // A non-empty allowlist that does not include bob.
    store.allowUser("someone");
    const denied = handleAdminCommand({
      message: message({ authorId: "bob", text: "!link carol" }),
      config: { ownerId: "owner1" },
      store,
    });
    expect(denied.reply).toContain("not allowed");
    const nonOwner = handleAdminCommand({
      message: message({ authorId: "bob", text: "!allow x" }),
      config: { ownerId: "owner1" },
      store,
    });
    expect(nonOwner.reply).toContain("Only the bot owner");
  });

  it("sets a per-chat conversation key with !conv and resets it", async () => {
    const store = new BotStateStore(await tempStateFile());
    handleAdminCommand({
      message: message({ authorId: "owner1", chatId: "c1", text: "!conv team" }),
      config: { ownerId: "owner1" },
      store,
    });
    expect(store.chat("c1").conversationKey).toBe("team");
    handleAdminCommand({
      message: message({ authorId: "owner1", chatId: "c1", text: "!conv reset" }),
      config: { ownerId: "owner1" },
      store,
    });
    expect(store.chat("c1").conversationKey).toBe("c1");
  });

  it("passes non-commands through", async () => {
    const store = new BotStateStore(await tempStateFile());
    const result = handleAdminCommand({
      message: message({ text: "just talking" }),
      config: { ownerId: "owner1" },
      store,
    });
    expect(result.handled).toBe(false);
  });
});

describe("linked identity", () => {
  it("resolves the linked user's workspace from the bot workspace", () => {
    expect(workspaceForLinkedUser("/data/agent/bot/user-bothash", undefined)).toBe("/data/agent/bot/user-bothash");
    expect(workspaceForLinkedUser("/data/agent/bot/user-bothash", "Ray")).toBe(
      join("/data/agent/bot", "user-" + keyHash("bot:Ray")),
    );
    // A directory hash (the user's own key hash) takes precedence over the fallback.
    expect(workspaceForLinkedUser("/data/agent/bot/user-bothash", "Ray", "rayownkeyhash123")).toBe(
      "/data/agent/bot/user-rayownkeyhash123",
    );
  });

  it("passes the directory hash into the per-chat workspace", async () => {
    const cfg = await tempConfig();
    new BotStateStore(cfg.stateFile).link("u1", "Ray");
    stubAgent([{ id: "resp_1", output: decide("reply", { text: "ok" }) }]);
    const fake = fakeAdapter();
    const looked: string[] = [];
    const runtime = createBotRuntime(cfg, fake.adapter, {
      directoryHash: (userId) => {
        looked.push(userId);
        return "rayownkeyhash123";
      },
    });
    await runtime.start();
    fake.inject(message({ id: "m1", authorId: "u1" }));
    await fake.waitForSends(1);
    expect(looked).toEqual(["Ray"]);
    await runtime.stop();
  });

  it("asserts the linked pi user header on bot requests", async () => {
    const cfg = await tempConfig();
    new BotStateStore(cfg.stateFile).link("u1", "Ray");
    const stub = stubAgent([{ id: "resp_1", output: decide("reply", { text: "ok" }) }]);
    const fake = fakeAdapter();
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message({ id: "m1", authorId: "u1" }));
    await fake.waitForSends(1);

    expect(stub.headers[0]?.["x-pi-bot-user"]).toBe("Ray");
    await runtime.stop();
  });

  it("does not assert an identity for unmapped users", async () => {
    const cfg = await tempConfig();
    const stub = stubAgent([{ id: "resp_1", output: decide("reply", { text: "ok" }) }]);
    const fake = fakeAdapter();
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message({ id: "m1", authorId: "stranger" }));
    await fake.waitForSends(1);

    expect(stub.headers[0]?.["x-pi-bot-user"]).toBeUndefined();
    await runtime.stop();
  });
});

describe("discord rate limits", () => {
  it("waits out a 429 and retries the send", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      if (calls === 1) {
        return new Response(JSON.stringify({ retry_after: 0.01, global: false }), {
          status: 429,
          headers: { "content-type": "application/json", "x-ratelimit-reset-after": "0.01" },
        });
      }
      return new Response(JSON.stringify({ id: "discord-1" }), { status: 200 });
    }) as unknown as typeof fetch;

    const adapter = createDiscordAdapter("token");
    const id = await adapter.send("c1", { text: "hi" });
    expect(id).toBe("discord-1");
    expect(calls).toBe(2);
  });

  it("gives up after the retry budget and throws", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response(JSON.stringify({ retry_after: 0.001 }), {
        status: 429,
        headers: { "x-ratelimit-reset-after": "0.001" },
      });
    }) as unknown as typeof fetch;

    const adapter = createDiscordAdapter("token");
    await expect(adapter.send("c1", { text: "hi" })).rejects.toThrow("429");
    // Initial call + 3 retries.
    expect(calls).toBe(4);
  });
});

describe("thread mode", () => {
  it("answers in a new thread off the triggering message", async () => {
    const cfg = await tempConfig();
    const store = new BotStateStore(cfg.stateFile);
    store.setThreadMode("c1", true);
    stubAgent([{ id: "resp_1", output: decide("reply", { text: "in a thread" }) }]);
    const fake = fakeAdapter();
    const threaded = withThreads(fake);
    const runtime = createBotRuntime(cfg, threaded.adapter);
    await runtime.start();
    fake.inject(message({ id: "m1" }));
    await fake.waitForSends(1);

    expect(threaded.threads).toEqual([{ chatId: "c1", name: "bot: hello", messageId: "m1" }]);
    expect(fake.sent[0]?.chatId).toBe("thread-1");
    await runtime.stop();
  });

  it("answers in the channel when thread mode is off", async () => {
    const cfg = await tempConfig();
    stubAgent([{ id: "resp_1", output: decide("reply", { text: "plain" }) }]);
    const fake = fakeAdapter();
    const threaded = withThreads(fake);
    const runtime = createBotRuntime(cfg, threaded.adapter);
    await runtime.start();
    fake.inject(message({ id: "m1" }));
    await fake.waitForSends(1);

    expect(threaded.threads).toHaveLength(0);
    expect(fake.sent[0]?.chatId).toBe("c1");
    await runtime.stop();
  });

  it("keeps steering keyed on the origin channel while answering in the thread", async () => {
    const cfg = await tempConfig();
    new BotStateStore(cfg.stateFile).setThreadMode("c1", true);
    stubAgent([
      { id: "resp_1", output: decide("reply", { text: "one" }) },
      { id: "resp_2", output: decide("reply", { text: "two" }) },
    ]);
    const fake = fakeAdapter();
    const threaded = withThreads(fake);
    const runtime = createBotRuntime(cfg, threaded.adapter);
    await runtime.start();
    fake.inject(message({ id: "m1" }));
    await fake.waitForSends(1);
    fake.inject(message({ id: "m2", text: "second" }));
    await fake.waitForSends(2);

    // Both replies land in threads, one thread per turn.
    expect(fake.sent.map((entry) => entry.chatId)).toEqual(["thread-1", "thread-2"]);
    await runtime.stop();
  });

  it("toggle command is owner only", async () => {
    const cfg = { ownerId: "owner1", commandPrefix: "!" };
    const store = new BotStateStore(await tempStateFile());
    const denied = handleAdminCommand({ message: message({ authorId: "u1", text: "!thread" }), config: cfg, store });
    expect(denied.reply).toContain("Only the bot owner");
    const ok = handleAdminCommand({ message: message({ authorId: "owner1", text: "!thread" }), config: cfg, store });
    expect(ok.reply).toContain("answers in a thread");
    expect(store.chat("c1").thread).toBe(true);
    handleAdminCommand({ message: message({ authorId: "owner1", text: "!thread off" }), config: cfg, store });
    expect(store.chat("c1").thread).toBeUndefined();
  });
});

describe("hot bot knobs", () => {
  it("picks up a botContextHours change from config.yaml without a restart", async () => {
    const cfg = await tempConfig({ historyLimit: 5, contextHours: 24 });
    writeFileSync(join(cfg.agentDir, "config.yaml"), "botContextHours: 1\n");
    const stub = stubAgent([{ id: "resp_1", output: decide("reply", { text: "ok" }) }]);
    // A message 2 hours old: inside the 24h boot window, outside the 1h knob.
    const fake = fakeAdapter([message({ id: "m0", text: "two-hours-ago", timestamp: Date.now() - 2 * 3_600_000 })]);
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message({ id: "m1", text: "what happened?" }));
    await fake.waitForSends(1);

    const prompt = String((stub.requests[0]?.input as { content: string }[])[0]?.content);
    expect(prompt).toContain("last 1h");
    await runtime.stop();
  });

  it("keeps the boot value when config.yaml is missing", () => {
    const boot = { historyLimit: 20, contextHours: 24, commandPrefix: "!" };
    expect(loadBotKnobs("/nonexistent", boot)).toEqual(boot);
  });
});

describe("queue depth", () => {
  it("drops the oldest queued message past the cap", async () => {
    const cfg = await tempConfig({ maxQueueDepth: 2 });
    const requests: Record<string, unknown>[] = [];
    const { promise: releaseFirst, resolve: release } = Promise.withResolvers<void>();
    let round = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      round++;
      if (round === 1) {
        await releaseFirst;
        return new Response(JSON.stringify({ id: "resp_1", output: decide("reply", { text: "first" }) }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ id: `resp_${round}`, output: decide("reply", { text: "ok" }) }), {
        status: 200,
      });
    }) as typeof fetch;

    const fake = fakeAdapter();
    const runtime = createBotRuntime(cfg, fake.adapter);
    await runtime.start();
    fake.inject(message({ id: "m1", text: "trigger" }));
    while (requests.length === 0) await Promise.resolve();
    for (const id of ["q1", "q2", "q3", "q4"]) fake.inject(message({ id, text: `queued ${id}` }));
    release();
    await fake.waitForSends(2);

    const prompt = String((requests[1]?.input as { content: string }[])[0]?.content);
    // Only the newest two survive the cap.
    expect(prompt).toContain("queued q4");
    expect(prompt).toContain("queued q3");
    expect(prompt).not.toContain("queued q1");
    await runtime.stop();
  });
});

describe("loadBotConfig", () => {
  it("reads the env contract", () => {
    expect(
      loadBotConfig({
        BOT_MODE: "Discord",
        BOT_TOKEN: "token",
        BOT_AGENT: "assistant",
        BOT_AGENT_API_URL: "http://agent.test/",
        BOT_AGENT_API_KEY: "key",
        OWNER_ID: "owner1",
      }),
    ).toEqual({
      mode: "discord",
      token: "token",
      agent: "assistant",
      apiUrl: "http://agent.test",
      apiKey: "key",
      historyLimit: 20,
      ownerId: "owner1",
      commandPrefix: "!",
      contextHours: 24,
      workspaceRoot: join(import.meta.dir, "..", "agent", "assistant", "user-" + keyHash("key")),
      stateFile: join(import.meta.dir, "..", "bot", "discord.json"),
      agentDir: join(import.meta.dir, "..", "agent", "assistant"),
    });
  });

  it("requires the core variables", () => {
    expect(() => loadBotConfig({ BOT_MODE: "discord" })).toThrow("BOT_TOKEN is required");
  });
});

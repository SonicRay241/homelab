import { isRecord } from "../guards.ts";
import type { BotAdapter, BotAttachment, BotMessage, BotSend } from "./types.ts";

/** Resolves an attachment to bytes: inline text, base64, or a remote URL fetch. */
async function attachmentBytes(attachment: BotAttachment): Promise<Uint8Array | null> {
  if (typeof attachment.text === "string") return new TextEncoder().encode(attachment.text);
  if (typeof attachment.base64 === "string") {
    try {
      return Uint8Array.from(atob(attachment.base64), (char) => char.charCodeAt(0));
    } catch {
      return null;
    }
  }
  if (typeof attachment.url === "string") {
    const response = await fetch(attachment.url).catch(() => null);
    if (!response?.ok) return null;
    return new Uint8Array(await response.arrayBuffer());
  }
  return null;
}

const API = "https://discord.com/api/v10";
/** GUILDS (1) | GUILD_MESSAGES (1<<9) | DIRECT_MESSAGES (1<<12) | MESSAGE_CONTENT (1<<15) */
const INTENTS = 1 | (1 << 9) | (1 << 12) | (1 << 15);
/** Retries for a rate-limited request before the error surfaces to the caller. */
const MAX_RATE_LIMIT_RETRIES = 3;
/** Upper bound on one rate-limit wait so a bogus retry_after cannot stall a turn. */
const MAX_RATE_LIMIT_WAIT_MS = 10_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * How long Discord asked us to wait on a 429. v10 reports seconds in both the
 * `X-RateLimit-Reset-After` header and the JSON body's `retry_after`.
 */
function retryAfterMs(response: Response, body: string): number {
  let value = Number(response.headers.get("x-ratelimit-reset-after"));
  if (!Number.isFinite(value) || value <= 0) {
    value = NaN;
    try {
      const parsed = JSON.parse(body) as { retry_after?: unknown };
      const fromBody = Number(parsed?.retry_after);
      if (Number.isFinite(fromBody) && fromBody > 0) value = fromBody;
    } catch {
      // Non-JSON 429 body: fall through to the default wait.
    }
  }
  // ponytail: a wait longer than a minute is a millisecond payload; seconds otherwise.
  const ms = Number.isFinite(value) ? (value > 60 ? value : value * 1000) : 1_000;
  return Math.min(MAX_RATE_LIMIT_WAIT_MS, Math.max(0, ms));
}

/** Discord channel types that carry direct messages without a guild. */
const CHANNEL_DM = 1;
const CHANNEL_GROUP_DM = 3;

function toMessage(
  payload: unknown,
  chatId: string,
  botId: string | null,
  dmChannelType: number | null = null,
): BotMessage | null {
  if (!isRecord(payload)) return null;
  const content = typeof payload.content === "string" ? payload.content : "";
  const author = isRecord(payload.author) ? payload.author : {};
  const id = typeof payload.id === "string" ? payload.id : "";
  if (!id) return null;
  const mentions = Array.isArray(payload.mentions) ? payload.mentions : [];
  const mentionsBot =
    !!botId &&
    (mentions.some((entry) => isRecord(entry) && entry.id === botId) ||
      (typeof payload.content === "string" && payload.content.includes(`<@${botId}>`)));
  // Strip the bot's own mention so the agent sees the request text, not markup.
  const text = botId ? content.replaceAll(`<@${botId}>`, "").replaceAll(`<@!${botId}>`, "").trim() : content.trim();
  const attachments = (Array.isArray(payload.attachments) ? payload.attachments : []).flatMap((entry) => {
    if (!isRecord(entry) || typeof entry.url !== "string") return [];
    return [
      {
        filename: typeof entry.filename === "string" ? entry.filename : "attachment",
        mimeType: typeof entry.content_type === "string" ? entry.content_type : undefined,
        url: entry.url,
      },
    ];
  });
  const replyToMessageId =
    isRecord(payload.message_reference) && typeof payload.message_reference.message_id === "string"
      ? payload.message_reference.message_id
      : isRecord(payload.referenced_message) && typeof payload.referenced_message.id === "string"
        ? payload.referenced_message.id
        : undefined;
  const noGuild = typeof payload.guild_id !== "string";
  // Without a guild, only a fetched channel type separates a 1:1 DM (always
  // addressed) from a group DM (mention-triggered); unknown defaults to DM.
  const isGroupDm = noGuild && dmChannelType === CHANNEL_GROUP_DM;
  return {
    id,
    chatId,
    authorId: typeof author.id === "string" ? author.id : "",
    authorName: typeof author.username === "string" ? author.username : "unknown",
    text,
    timestamp: typeof payload.timestamp === "string" ? Date.parse(payload.timestamp) : Date.now(),
    fromBot: Boolean(author.bot) || (!!botId && author.id === botId),
    guildId: typeof payload.guild_id === "string" ? payload.guild_id : undefined,
    isDm: noGuild && !isGroupDm,
    ...(isGroupDm ? { isGroupDm: true } : {}),
    mentionsBot,
    ...(replyToMessageId ? { replyToMessageId } : {}),
    ...(attachments.length ? { attachments } : {}),
  };
}

/**
 * Discord binding: REST for send/history/edit, Gateway WebSocket for inbound
 * messages. Requires the bot to have the Message Content privileged intent
 * enabled in the Developer Portal (or messages arrive with empty content).
 */
export function createDiscordAdapter(token: string): BotAdapter {
  let ws: WebSocket | null = null;
  let heartbeat: Timer | undefined;
  let seq: number | null = null;
  let botId: string | null = null;
  let stopped = false;
  /** Gateway session id from READY; present means the next connect can resume instead of identify. */
  let sessionId: string | null = null;
  /** False while a heartbeat waits for its op 11 ACK: a second tick without one means a dead socket. */
  let acked = true;
  let onMessage: ((message: BotMessage) => void) | null = null;
  /** Cached channel types for guild-less chats, so DMs and group DMs are told apart once. */
  const dmChannelTypes = new Map<string, number>();

  async function dmChannelType(channelId: string): Promise<number | null> {
    const cached = dmChannelTypes.get(channelId);
    if (cached !== undefined) return cached;
    try {
      const channel = await api(`/channels/${encodeURIComponent(channelId)}`);
      const type = isRecord(channel) && typeof channel.type === "number" ? channel.type : null;
      if (type !== null) dmChannelTypes.set(channelId, type);
      return type;
    } catch {
      return null;
    }
  }

  /**
   * One Discord REST call: adds auth, waits out 429s (honouring retry_after) and
   * returns the final response. Form bodies keep their own multipart content type.
   */
  async function request(path: string, init: RequestInit = {}): Promise<Response> {
    const multipart = typeof FormData !== "undefined" && init.body instanceof FormData;
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(`${API}${path}`, {
        ...init,
        headers: {
          authorization: `Bot ${token}`,
          ...(multipart ? {} : { "content-type": "application/json" }),
          ...(init.headers ?? {}),
        },
      });
      if (response.status !== 429 || attempt >= MAX_RATE_LIMIT_RETRIES) return response;
      const wait = retryAfterMs(response, await response.text().catch(() => ""));
      console.warn(`[bot:discord] rate limited on ${init.method ?? "GET"} ${path}, retrying in ${wait}ms`);
      await sleep(wait);
    }
  }

  async function api(path: string, init: RequestInit = {}): Promise<unknown> {
    const response = await request(path, init);
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`discord ${init.method ?? "GET"} ${path} -> ${response.status}: ${body.slice(0, 300)}`);
    }
    if (response.status === 204) return null;
    return response.json().catch(() => null);
  }

  function heartbeatSend(): void {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (!acked) {
      // The socket stopped answering: no ACK since the last beat, so it is a zombie.
      console.warn("[bot:discord] gateway heartbeat unacknowledged, reconnecting");
      ws.close();
      return;
    }
    acked = false;
    ws.send(JSON.stringify({ op: 1, d: seq }));
  }

  function connect(url: string): void {
    if (stopped) return;
    acked = true;
    ws = new WebSocket(`${url}?v=10&encoding=json`);
    ws.addEventListener("message", (event) => {
      let packet: unknown;
      try {
        packet = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (!isRecord(packet)) return;
      const op = packet.op;
      if (typeof packet.s === "number") seq = packet.s;
      if (op === 10) {
        // Hello: start heartbeat at the interval Discord asked for, then identify.
        const interval = isRecord(packet.d) && typeof packet.d.heartbeat_interval === "number"
          ? packet.d.heartbeat_interval
          : 41_250;
        clearInterval(heartbeat);
        heartbeat = setInterval(heartbeatSend, interval);
        heartbeat.unref?.();
        if (sessionId) {
          // Resume the existing session so messages sent during the outage are replayed.
          ws?.send(JSON.stringify({ op: 6, d: { token, session_id: sessionId, seq } }));
        } else {
          ws?.send(
            JSON.stringify({
              op: 2,
              d: { token, intents: INTENTS, properties: { os: "linux", browser: "pi-assistant-bot" } },
            }),
          );
        }
      } else if (op === 1) {
        heartbeatSend();
      } else if (op === 11) {
        acked = true;
      } else if (op === 7) {
        // Discord asks us to reconnect and resume.
        ws?.close();
      } else if (op === 9) {
        // Invalid session: `d` is whether the session may be resumed at all.
        if (!isRecord(packet) || packet.d !== true) {
          sessionId = null;
          seq = null;
        }
        console.warn(`[bot:discord] gateway invalid session resumable=${String(packet.d)}`);
        ws?.close();
      } else if (op === 0 && packet.t === "READY" && isRecord(packet.d)) {
        botId = isRecord(packet.d.user) && typeof packet.d.user.id === "string" ? packet.d.user.id : null;
        sessionId = typeof packet.d.session_id === "string" ? packet.d.session_id : null;
        console.log(`[bot:discord] gateway ready as ${botId ?? "unknown"} session=${sessionId ?? "-"}`);
      } else if (op === 0 && packet.t === "MESSAGE_CREATE" && isRecord(packet.d)) {
        const payload = packet.d;
        const channelId = typeof payload.channel_id === "string" ? payload.channel_id : "";
        if (!channelId) return;
        const noGuild = typeof payload.guild_id !== "string";
        void (noGuild ? dmChannelType(channelId) : Promise.resolve(null)).then((type) => {
          const message = toMessage(payload, channelId, botId, type);
          // Ignore bots and webhooks. The runtime decides what to answer: admin
          // commands work without a mention, ordinary messages need one (in a
          // guild or a group DM; a 1:1 DM is always addressed).
          if (!message || message.fromBot) return;
          if (!message.text) {
            // Empty content means the Message Content intent is not enabled for this bot.
            if (message.mentionsBot || message.isDm) {
              console.warn(
                `[bot:discord] addressed message ${message.id} arrived without text; ` +
                  "enable the Message Content privileged intent in the Developer Portal",
              );
            }
            return;
          }
          onMessage?.(message);
        });
      } else if (op === 0 && packet.t === "INVALID_SESSION") {
        // Not resumable: the next connection has to identify from scratch.
        sessionId = null;
        seq = null;
        console.warn("[bot:discord] gateway invalid session, reconnecting");
        ws?.close();
      }
    });
    ws.addEventListener("error", (event) => {
      console.error(`[bot:discord] gateway socket error: ${String(event)}`);
    });
    ws.addEventListener("close", (event) => {
      clearInterval(heartbeat);
      heartbeat = undefined;
      console.warn(`[bot:discord] gateway closed code=${event.code} reason=${event.reason || "-"}`);
      if (stopped) return;
      // Reconnect straight to the known gateway url: a live session resumes, a
      // fresh one needs a new /gateway/bot lookup only on the first connect.
      if (gatewayUrl) setTimeout(() => connect(gatewayUrl!), 3_000);
      else setTimeout(() => void startGateway(), 3_000);
    });
  }

  let gatewayUrl: string | null = null;
  async function startGateway(): Promise<void> {
    try {
      const info = await api("/gateway/bot");
      if (isRecord(info) && typeof info.url === "string") gatewayUrl = info.url;
      if (isRecord(info) && isRecord(info.user) && typeof info.user.id === "string") botId = info.user.id;
      if (gatewayUrl) connect(gatewayUrl);
    } catch (error) {
      console.error(`[bot:discord] gateway connect failed: ${String(error)}`);
      if (!stopped) setTimeout(() => void startGateway(), 5_000);
    }
    if (!gatewayUrl) {
      console.error("[bot:discord] gateway lookup returned no url; retrying");
      if (!stopped) setTimeout(() => void startGateway(), 5_000);
    }
  }

  return {
    mode: "discord",
    maxMessageLength: 2_000,
    async start(callback) {
      onMessage = callback;
      stopped = false;
      await startGateway();
    },
    async stop() {
      stopped = true;
      sessionId = null;
      seq = null;
      clearInterval(heartbeat);
      heartbeat = undefined;
      ws?.close();
      ws = null;
    },
    async send(chatId: string, message: BotSend): Promise<string | null> {
      const attachments = message.attachments ?? [];
      if (!message.text.trim() && attachments.length === 0) {
        console.warn("[bot:discord] refusing to send an empty message");
        return null;
      }
      if (attachments.length) {
        const form = new FormData();
        const payload: Record<string, unknown> = { content: message.text, attachments: [] };
        if (message.replyTo) {
          payload.message_reference = { message_id: message.replyTo, fail_if_not_exists: false };
        }
        for (const [index, attachment] of attachments.entries()) {
          const bytes = await attachmentBytes(attachment);
          if (!bytes) continue;
          form.append(`files[${index}]`, new Blob([bytes]), attachment.filename);
          (payload.attachments as Record<string, unknown>[]).push({ id: index, filename: attachment.filename });
        }
        form.append("payload_json", JSON.stringify(payload));
        const response = await request(`/channels/${encodeURIComponent(chatId)}/messages`, {
          method: "POST",
          body: form,
        });
        if (!response.ok) {
          const detail = await response.text().catch(() => "");
          throw new Error(`discord POST /messages (multipart) -> ${response.status}: ${detail.slice(0, 300)}`);
        }
        const result: unknown = await response.json().catch(() => null);
        return isRecord(result) && typeof result.id === "string" ? result.id : null;
      }
      const body: Record<string, unknown> = { content: message.text };
      if (message.replyTo) {
        body.message_reference = { message_id: message.replyTo, fail_if_not_exists: false };
      }
      const result = await api(`/channels/${encodeURIComponent(chatId)}/messages`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      return isRecord(result) && typeof result.id === "string" ? result.id : null;
    },
    async history(chatId: string, limit: number): Promise<BotMessage[]> {
      const capped = Math.max(1, Math.min(100, Math.floor(limit)));
      const rows = await api(`/channels/${encodeURIComponent(chatId)}/messages?limit=${capped}`);
      if (!Array.isArray(rows)) return [];
      // Discord returns newest first; normalize to oldest first.
      return rows
        .map((row) => toMessage(row, chatId, botId))
        .filter((message): message is BotMessage => message !== null)
        .reverse();
    },
    async message(chatId: string, messageId: string): Promise<BotMessage | null> {
      try {
        const row = await api(
          `/channels/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}`,
        );
        return row ? toMessage(row, chatId, botId) : null;
      } catch {
        return null;
      }
    },
    async react(chatId: string, messageId: string, emoji: string, remove = false): Promise<boolean> {
      try {
        const url =
          `${API}/channels/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}` +
          `/reactions/${encodeURIComponent(emoji)}/@me`;
        const response = await fetch(url, {
          method: remove ? "DELETE" : "PUT",
          headers: { authorization: `Bot ${token}` },
        });
        return response.ok;
      } catch {
        return false;
      }
    },
    async createThread(chatId: string, name: string, messageId: string): Promise<string | null> {
      try {
        // A public thread started from the triggering message, archived after a day idle.
        const result = await api(
          `/channels/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}/threads`,
          { method: "POST", body: JSON.stringify({ name: name.slice(0, 100), auto_archive_duration: 1_440 }) },
        );
        return isRecord(result) && typeof result.id === "string" ? result.id : null;
      } catch {
        return null;
      }
    },
    async typing(chatId: string): Promise<boolean> {
      try {
        const response = await request(`/channels/${encodeURIComponent(chatId)}/typing`, { method: "POST" });
        return response.ok;
      } catch {
        return false;
      }
    },
    async edit(chatId: string, messageId: string, text: string): Promise<boolean> {
      try {
        await api(`/channels/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}`, {
          method: "PATCH",
          body: JSON.stringify({ content: text }),
        });
        return true;
      } catch {
        return false;
      }
    },
  };
}

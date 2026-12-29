import { isValidUserId } from "../config.ts";
import type { InfisicalClient } from "./infisical.ts";

/** Header Open WebUI sends when ENABLE_FORWARD_USER_INFO_HEADERS=true. */
export const OWUI_EMAIL_HEADER = "x-openwebui-user-email";

/** Header carrying the Open WebUI chat id (sent with forwarded user info). */
export const OWUI_CHAT_ID_HEADER = "x-openwebui-chat-id";

/** True when the chat id marks an unsaved Open WebUI chat (`temporary:` now, `local:` legacy). */
export function isTemporaryChat(chatId: string | null | undefined): boolean {
  return typeof chatId === "string" && (chatId.startsWith("temporary:") || chatId.startsWith("local:"));
}

export interface OpenwebuiConfig {
  /** Infisical secret name holding the shared Open WebUI API key. */
  keySecret: string;
  /** Infisical path holding that secret. */
  keyPath: string;
  /** Infisical path whose secret names are user emails and values are assistant user ids. */
  mappingPath: string;
}

export const OWUI_DEFAULTS: OpenwebuiConfig = {
  keySecret: "owui-key",
  keyPath: "/",
  mappingPath: "/owui-mapping",
};

/**
 * Infisical-backed Open WebUI bridge: one shared API key for the OWUI connection, plus an
 * email -> user id map. Refreshes atomically; failed or empty fetches keep the last good set.
 */
export class OpenwebuiDirectory {
  private sharedKey = "";
  private emails = new Map<string, string>();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly client: InfisicalClient,
    private readonly refreshMs: number,
    private readonly config: OpenwebuiConfig = OWUI_DEFAULTS,
  ) {}

  get ready(): boolean {
    return this.sharedKey !== "" && this.emails.size > 0;
  }

  /** True when the presented token is the shared Open WebUI key. */
  isSharedKey(token: string): boolean {
    return token !== "" && this.sharedKey !== "" && token === this.sharedKey;
  }

  /** Assistant user id for an Open WebUI account email, or null when unmapped. */
  userForEmail(email: string): string | null {
    return this.emails.get(email.trim().toLowerCase()) ?? null;
  }

  async refresh(): Promise<number> {
    const [keySecrets, mapping] = await Promise.all([
      this.client.listSecrets(this.config.keyPath),
      this.client.listSecrets(this.config.mappingPath),
    ]);
    const key = keySecrets.find((secret) => secret.name.trim() === this.config.keySecret)?.value.trim() ?? "";
    if (!key) throw new Error(`Infisical path ${this.config.keyPath} has no ${this.config.keySecret} secret`);

    const next = new Map<string, string>();
    for (const secret of mapping) {
      const email = secret.name.trim().toLowerCase();
      const user = secret.value.trim();
      if (!email || !user) continue;
      if (!isValidUserId(user)) {
        console.warn(`[owui] ignoring mapping ${email}: invalid user id ${JSON.stringify(user)}`);
        continue;
      }
      next.set(email, user);
    }
    if (next.size === 0) throw new Error(`Infisical path ${this.config.mappingPath} has no usable mappings`);
    this.sharedKey = key;
    this.emails = next;
    return next.size;
  }

  async start(): Promise<void> {
    try {
      console.log(`[owui] loaded shared key and ${await this.refresh()} user mappings`);
    } catch (error) {
      console.error(`[owui] initial load failed, ${OWUI_EMAIL_HEADER} requests serve 503 until it succeeds: ${String(error)}`);
    }
    this.timer = setInterval(() => {
      this.refresh().catch((error) =>
        console.error(`[owui] refresh failed, keeping previous key and mappings: ${String(error)}`),
      );
    }, this.refreshMs);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }
}

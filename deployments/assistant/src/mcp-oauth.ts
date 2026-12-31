import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  auth,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { isRecord } from "./guards.ts";
import { writePrivateFile } from "./secrets.ts";

/** Where the browser sends the user after consent; a loopback URL never resolves inside a container. */
export function oauthRedirectUrl(): string {
  return process.env.MCP_OAUTH_CALLBACK?.trim() || "http://127.0.0.1:53682/callback";
}

/** Refresh a bit before expiry, so a tool call never rides an expiring token. */
const REFRESH_MARGIN_MS = 120_000;

interface StoredAuth {
  clientInformation?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  expiresAt?: number;
  codeVerifier?: string;
  discoveryState?: OAuthDiscoveryState;
  /** Authorization URL waiting for the user to consent and paste the callback back. */
  pendingAuthorizationUrl?: string;
  lastError?: string;
}

function slug(name: string): string {
  return name.replace(/[^A-Za-z0-9_.-]+/g, "_");
}

/** Persists one MCP server's OAuth state as a private JSON file under `<mcpDir>/.oauth/`. */
export function oauthStateFile(mcpDir: string, serverName: string): string {
  return join(mcpDir, ".oauth", `${slug(serverName)}.json`);
}

/**
 * File-backed `OAuthClientProvider` for one MCP server. Everything the SDK hands it
 * (dynamic client registration, tokens, PKCE verifier, discovery state) is stored
 * atomically with mode 0600 so a crash mid-write cannot destroy a rotating refresh token.
 */
export class McpOAuthProvider implements OAuthClientProvider {
  private stored: StoredAuth;

  constructor(readonly file: string) {
    this.stored = this.load();
  }

  private load(): StoredAuth {
    if (!existsSync(this.file)) return {};
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8"));
      return isRecord(parsed) ? (parsed as StoredAuth) : {};
    } catch {
      return {};
    }
  }

  private save(): void {
    writePrivateFile(this.file, `${JSON.stringify(this.stored, null, 2)}\n`);
  }

  get redirectUrl(): string {
    return oauthRedirectUrl();
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "pi-assistant",
      redirect_uris: [this.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    } as OAuthClientMetadata;
  }

  state(): string {
    return randomBytes(16).toString("hex");
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    return this.stored.clientInformation;
  }

  saveClientInformation(info: OAuthClientInformationMixed): void {
    this.stored.clientInformation = info;
    this.save();
  }

  tokens(): OAuthTokens | undefined {
    return this.stored.tokens;
  }

  saveTokens(tokens: OAuthTokens): void {
    const expiresIn = typeof tokens.expires_in === "number" ? tokens.expires_in : undefined;
    this.stored.tokens = tokens;
    this.stored.expiresAt = expiresIn ? Date.now() + expiresIn * 1_000 : undefined;
    this.stored.pendingAuthorizationUrl = undefined;
    this.stored.lastError = undefined;
    this.save();
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.stored.codeVerifier = codeVerifier;
    this.save();
  }

  codeVerifier(): string {
    return this.stored.codeVerifier ?? "";
  }

  redirectToAuthorization(url: URL): void {
    // No browser inside the container: hold the URL for the mcp_login tool to hand out.
    this.stored.pendingAuthorizationUrl = url.toString();
    this.save();
  }

  saveDiscoveryState(discovery: OAuthDiscoveryState): void {
    this.stored.discoveryState = discovery;
    this.save();
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    return this.stored.discoveryState;
  }

  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): void {
    if (scope === "all") {
      this.stored = { discoveryState: this.stored.discoveryState };
    } else if (scope === "client") {
      delete this.stored.clientInformation;
    } else if (scope === "tokens") {
      delete this.stored.tokens;
      delete this.stored.expiresAt;
    } else if (scope === "verifier") {
      delete this.stored.codeVerifier;
    } else {
      delete this.stored.discoveryState;
    }
    this.save();
  }

  get pendingAuthorizationUrl(): string | undefined {
    return this.stored.pendingAuthorizationUrl;
  }

  get expiresAt(): number | undefined {
    return this.stored.expiresAt;
  }

  /** A stored refresh token means the server needs no human again. */
  get hasRefreshToken(): boolean {
    return typeof this.stored.tokens?.refresh_token === "string";
  }

  get lastError(): string | undefined {
    return this.stored.lastError;
  }

  recordError(message: string): void {
    this.stored.lastError = message;
    this.save();
  }
}

/**
 * Keeps one server's token fresh. Rotation means two concurrent refreshes with the same
 * refresh token can invalidate the pair, so refreshes are single-flight and proactive.
 */
export class McpOAuth {
  /** ponytail: one in-flight promise per server covers our proactive refresh; the SDK's own 401 refresh path stays as-is. */
  private refreshing: Promise<void> | null = null;

  constructor(
    readonly provider: McpOAuthProvider,
    private readonly serverUrl: string,
  ) {}

  /** Tokens are missing or about to expire, and a refresh token can fix that. */
  private needsRefresh(): boolean {
    if (!this.provider.hasRefreshToken) return false;
    const expiresAt = this.provider.expiresAt;
    return expiresAt !== undefined && expiresAt - Date.now() < REFRESH_MARGIN_MS;
  }

  async ensureFresh(): Promise<void> {
    if (!this.needsRefresh()) return;
    this.refreshing ??= (async () => {
      try {
        await auth(this.provider, { serverUrl: this.serverUrl });
      } catch (error) {
        this.provider.recordError(error instanceof Error ? error.message : String(error));
      }
    })().finally(() => {
      this.refreshing = null;
    });
    await this.refreshing;
  }

  /** `fetch` for the SDK transport: refresh first, then hand the request through. */
  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    await this.ensureFresh();
    return fetch(input as string, init);
  };

  /** Exchanges the pasted callback's authorization code for tokens. */
  async finish(callbackUrl: string): Promise<void> {
    const url = new URL(callbackUrl.trim());
    const code = url.searchParams.get("code");
    if (!code) {
      const error = url.searchParams.get("error_description") ?? url.searchParams.get("error");
      throw new Error(error ? `authorization failed: ${error}` : "callback URL has no code parameter");
    }
    await auth(this.provider, { serverUrl: this.serverUrl, authorizationCode: code });
  }
}

/** Pending logins across a registry, keyed by directory + server name. */
export type OAuthRegistry = Map<string, McpOAuth>;

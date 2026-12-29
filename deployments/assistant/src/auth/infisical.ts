import type { InfisicalConfig } from "../config.ts";
import { isRecord } from "../guards.ts";

export type SecretEntry = {
  /** Secret name, used as the user id. */
  name: string;
  /** Secret value: the client API key. */
  value: string;
};

export type InfisicalClient = {
  listSecrets(secretPath?: string): Promise<SecretEntry[]>;
};

const TIMEOUT_MS = 10_000;
const TOKEN_EXPIRY_MARGIN_MS = 60_000;

async function errorSnippet(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 200);
  } catch {
    return "";
  }
}

export function createInfisicalClient(cfg: InfisicalConfig): InfisicalClient {
  let cached: { token: string; expiresAt: number } | null = null;
  let pendingLogin: Promise<string> | null = null;

  function login(): Promise<string> {
    if (!pendingLogin) {
      pendingLogin = (async () => {
        const res = await fetch(`${cfg.baseUrl}/api/v1/auth/universal-auth/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ clientId: cfg.clientId, clientSecret: cfg.clientSecret }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(`Infisical login failed: HTTP ${res.status} ${await errorSnippet(res)}`);

        const json: unknown = await res.json();
        if (!isRecord(json) || typeof json.accessToken !== "string") {
          throw new Error("Infisical login response is missing accessToken");
        }
        const expiresIn = typeof json.expiresIn === "number" ? json.expiresIn : 3600;
        cached = {
          token: json.accessToken,
          expiresAt: Date.now() + expiresIn * 1000 - TOKEN_EXPIRY_MARGIN_MS,
        };
        return json.accessToken;
      })().finally(() => {
        pendingLogin = null;
      });
    }
    return pendingLogin;
  }

  async function accessToken(): Promise<string> {
    if (cached && cached.expiresAt > Date.now()) return cached.token;
    return login();
  }

  async function fetchSecrets(retryOnUnauthorized: boolean, secretPath: string): Promise<SecretEntry[]> {
    const query = new URLSearchParams({
      workspaceId: cfg.projectId,
      environment: cfg.environment,
      secretPath,
    });
    const res = await fetch(`${cfg.baseUrl}/api/v3/secrets/raw?${query}`, {
      headers: { authorization: `Bearer ${await accessToken()}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    if (res.status === 401 && retryOnUnauthorized) {
      cached = null;
      return fetchSecrets(false, secretPath);
    }
    if (!res.ok) throw new Error(`Infisical secrets request failed: HTTP ${res.status} ${await errorSnippet(res)}`);

    const json: unknown = await res.json();
    if (!isRecord(json) || !Array.isArray(json.secrets)) {
      throw new Error("Infisical secrets response is missing a secrets array");
    }
    const secrets: SecretEntry[] = [];
    for (const secret of json.secrets) {
      if (!isRecord(secret)) continue;
      if (typeof secret.secretKey !== "string" || typeof secret.secretValue !== "string") continue;
      secrets.push({ name: secret.secretKey, value: secret.secretValue });
    }
    return secrets;
  }

  return { listSecrets: (secretPath = cfg.secretPath) => fetchSecrets(true, secretPath) };
}

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Per-agent secret storage: `<agentDir>/secrets.json`, mode 0600. */
export function secretsFile(agentDir: string): string {
  return join(agentDir, "secrets.json");
}

export function readSecrets(agentDir: string): Record<string, string> {
  const file = secretsFile(agentDir);
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    );
  } catch {
    return {};
  }
}

/** Writes a file atomically (temp + rename) with owner-only permissions. */
export function writePrivateFile(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, content, { encoding: "utf8", mode: 0o600 });
  renameSync(temp, file);
  try {
    chmodSync(file, 0o600);
  } catch {
    // Best effort on filesystems without POSIX modes.
  }
}

export function writeSecret(agentDir: string, name: string, value: string): void {
  const secrets = readSecrets(agentDir);
  secrets[name] = value;
  writePrivateFile(secretsFile(agentDir), `${JSON.stringify(secrets, null, 2)}\n`);
}

/**
 * Expands `${VAR}` from the process environment, `${secret:NAME}` from the agent's
 * secrets file, and `${file:/path}` from a file's trimmed contents.
 */
export function expandConfigValue(value: string, agentDir: string): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => process.env[name] ?? "")
    .replace(/\$\{secret:([A-Za-z0-9_.-]+)\}/g, (_match, name: string) => readSecrets(agentDir)[name] ?? "")
    .replace(/\$\{file:([^}]+)\}/g, (_match, path: string) => {
      try {
        return readFileSync(path, "utf8").trim();
      } catch {
        return "";
      }
    });
}

import { sanitizePart } from "./mcp.ts";

/**
 * Per-agent tool scope read from `config.yaml` on every request (hot), so flipping a
 * capability needs no restart. This is accident and prompt-injection hygiene, not a
 * security boundary: every agent runs as the same uid in one container.
 *
 *   tools:
 *     allow: [memory, skill_*, session_*]   # empty = everything not denied
 *     deny: [bash]
 *     mcpDeny: [dokploy]                    # MCP server names
 *   shell: off | low | high                 # off drops bash, low restricts PATH
 */
export const SHELL_TIERS = ["off", "low", "high"] as const;
export type ShellTier = (typeof SHELL_TIERS)[number];

export function normalizeShellTier(value: string): ShellTier | undefined {
  const normalized = value.trim().toLowerCase();
  return (SHELL_TIERS as readonly string[]).includes(normalized) ? (normalized as ShellTier) : undefined;
}

export interface ToolScope {
  shell: ShellTier;
  /** Empty means every tool not denied. */
  allow: string[];
  /** Wins over `allow`. */
  deny: string[];
  /** MCP server names whose tools are hidden. */
  mcpDeny: string[];
}

/** `low` by default: a new agent gets scripting/HTTP tools but not ssh, tailscale or package managers. */
export const DEFAULT_TOOL_SCOPE: ToolScope = { shell: "low", allow: [], deny: [], mcpDeny: [] };

/** Scope block marker; the block is rebuilt per request so the prompt never advertises stale tools. */
export const TOOL_SCOPE_HEADER = "# Tools available in this conversation";

/**
 * Whether any tool is actually hidden from the model. A `low` shell keeps `server_bash`
 * (only its PATH is narrowed and its description says so), so it does not count here.
 */
export function isRestricted(scope: ToolScope): boolean {
  return scope.shell === "off" || scope.allow.length > 0 || scope.deny.length > 0 || scope.mcpDeny.length > 0;
}

/**
 * Tools are named `server_memory` on the wire; config may write `memory`. MCP
 * tools are `mcp__<server>_<tool>`, and config may name the server alone
 * (`dokploy`) to allow all of its tools. A trailing `*` is a prefix.
 */
function namesTool(pattern: string, toolName: string): boolean {
  const wanted = pattern.trim().toLowerCase();
  if (!wanted) return false;
  const name = toolName.toLowerCase();
  const candidates = [name, name.replace(/^server_/, "")];
  if (name.startsWith("mcp__")) {
    const rest = name.slice("mcp__".length);
    candidates.push(rest);
    // `dokploy` (or `dokploy_*`) allows every tool of a server whose name may
    // itself contain underscores, so match it as the `mcp__<pattern>_` prefix.
    if (rest.startsWith(`${wanted}_`)) return true;
    if (wanted.endsWith("*") && rest.startsWith(wanted.slice(0, -1))) return true;
  }
  if (wanted.endsWith("*")) return candidates.some((candidate) => candidate.startsWith(wanted.slice(0, -1)));
  return candidates.includes(wanted);
}

export function toolAllowed(scope: ToolScope, toolName: string): boolean {
  if (scope.deny.some((pattern) => namesTool(pattern, toolName))) return false;
  return scope.allow.length === 0 || scope.allow.some((pattern) => namesTool(pattern, toolName));
}

export function mcpToolDenied(scope: ToolScope, toolName: string): boolean {
  if (!toolName.startsWith("mcp__")) return false;
  return scope.mcpDeny.some((server) => toolName.startsWith(`mcp__${sanitizePart(server, "server")}_`));
}

/** Allow entries matching none of the offered tools are a typo: name them so the config fails loudly. */
export function unmatchedAllowEntries(scope: ToolScope, toolNames: string[]): string[] {
  return scope.allow.filter((pattern) => !toolNames.some((name) => namesTool(pattern, name)));
}

export function toolScopeInstructions(toolNames: string[], scope: ToolScope): string | null {
  if (!isRestricted(scope)) return null;
  const offered = toolNames.length ? toolNames.map((name) => `\`${name}\``).join(", ") : "none";
  return `${TOOL_SCOPE_HEADER}
This agent runs with a restricted toolset. Tools you may call: ${offered}.
Anything not listed is unavailable to you — do not try to call it or work around it. Capabilities are set by the agent's owner, so answer from the tools you have and say so when one you need is missing.`;
}

/** Drops a scope block from a stored prompt so the current scope replaces it instead of stacking. */
export function stripToolScope(prompt: string): string {
  const marker = prompt.indexOf(`\n\n${TOOL_SCOPE_HEADER}`);
  return marker < 0 ? prompt : prompt.slice(0, marker);
}

/** PATH allowlist for the `low` shell tier: scripting and HTTP, no ssh/tailscale/package managers. */
export const LOW_SHELL_BINARIES = [
  "bash", "sh", "cat", "ls", "grep", "sed", "awk", "head", "tail", "wc", "sort", "uniq", "cut", "tr",
  "find", "xargs", "mkdir", "cp", "mv", "rm", "touch", "date", "echo", "printf", "env", "which",
  "stat", "file", "tar", "gzip", "base64", "sha256sum", "diff", "sleep", "uname", "whoami", "pwd",
  "dirname", "basename", "realpath", "curl", "jq", "rg", "python3",
];

import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve, sep } from "node:path";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type, type Static } from "@mariozechner/pi-ai";
import type { AssistantConfig } from "./config.ts";
import { LOW_SHELL_BINARIES, type ShellTier } from "./capabilities.ts";

/** Builds a directory of symlinks holding only the low-tier binaries that exist on this host. */
function buildLowShellPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "assistant-lowshell-"));
  for (const name of LOW_SHELL_BINARIES) {
    const source = Bun.which(name);
    if (!source) continue;
    try {
      symlinkSync(source, join(dir, name));
    } catch {
      // A missing binary just is not offered on this host.
    }
  }
  return dir;
}

/** The host's binaries do not change while we run, so build this once, not per request. */
let lowShellPathCache: string | undefined;
function lowShellPath(): string {
  lowShellPathCache ??= buildLowShellPath();
  return lowShellPathCache;
}

const MAX_READ_BYTES = 5 * 1024 * 1024;
const MAX_WRITE_CHARS = 2 * 1024 * 1024;
const MAX_READ_LINES = 2_000;
const MAX_OUTPUT_CHARS = 100_000;

export function workspaceDirectory(config: AssistantConfig, userHash: string): string {
  return join(config.agentDir, `user-${userHash}`);
}

function resolveInWorkspace(root: string, requested: string): string {
  const base = resolve(root);
  const target = resolve(base, requested || ".");
  if (target !== base && !target.startsWith(base + sep)) {
    throw new Error(`Path escapes the workspace: ${requested}`);
  }
  return target;
}

function text(value: string) {
  return { content: [{ type: "text" as const, text: value }], details: {} };
}

const ReadParams = Type.Object({
  path: Type.String({ description: "Path relative to the workspace" }),
  offset: Type.Optional(Type.Number({ description: "1-based first line (default 1)" })),
  limit: Type.Optional(Type.Number({ description: `Maximum lines (default ${MAX_READ_LINES})` })),
});

const WriteParams = Type.Object({
  path: Type.String({ description: "Path relative to the workspace" }),
  content: Type.String({ description: "Full file content to write" }),
});

const EditParams = Type.Object({
  path: Type.String({ description: "Path relative to the workspace" }),
  old_string: Type.String({ description: "Exact text to replace; must be unique unless replace_all is true" }),
  new_string: Type.String({ description: "Replacement text" }),
  replace_all: Type.Optional(Type.Boolean({ description: "Replace every occurrence (default false)" })),
});

const BashParams = Type.Object({
  command: Type.String({ description: "Shell command; it starts in the workspace" }),
  timeout_ms: Type.Optional(Type.Number({ description: "Timeout in milliseconds (default 30000, max 120000)" })),
});

type ReadArgs = Static<typeof ReadParams>;
type WriteArgs = Static<typeof WriteParams>;
type EditArgs = Static<typeof EditParams>;
type BashArgs = Static<typeof BashParams>;

const IMAGE_EXTENSIONS: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

function readTool(root: string): AgentTool<typeof ReadParams> {
  return {
    name: "read",
    label: "Read File",
    description:
      "Read a UTF-8 file from the user's workspace. Image files (.png, .jpg, .webp, .gif) come back as an " +
      "image the model can see. offset/limit are 1-based line numbers. " +
      "Paths outside the workspace are rejected.",
    parameters: ReadParams,
    execute: async (_id, params) => {
      const file = resolveInWorkspace(root, params.path);
      const info = await stat(file);
      if (info.size > MAX_READ_BYTES) throw new Error(`File is too large (${info.size} bytes; max ${MAX_READ_BYTES})`);
      const extension = extname(file).toLowerCase();
      const mimeType = IMAGE_EXTENSIONS[extension];
      if (mimeType) {
        const bytes = await readFile(file);
        return {
          content: [
            { type: "text" as const, text: `Image ${params.path} (${info.size} bytes)` },
            { type: "image" as const, mimeType, data: bytes.toString("base64") },
          ],
          details: {},
        };
      }
      const content = await readFile(file, "utf8");
      const lines = content.split("\n");
      const offset = Math.max(1, Math.floor(params.offset ?? 1));
      const limit = Math.max(1, Math.min(MAX_READ_LINES, Math.floor(params.limit ?? MAX_READ_LINES)));
      const selected = lines.slice(offset - 1, offset - 1 + limit);
      const truncated = offset - 1 + limit < lines.length;
      return text(
        `${selected.join("\n")}${truncated ? `\n\n[truncated at ${limit} lines; file has ${lines.length} lines]` : ""}`,
      );
    },
  };
}

function writeTool(root: string): AgentTool<typeof WriteParams> {
  return {
    name: "write",
    label: "Write File",
    description: "Write a UTF-8 file in the user's workspace, creating parent directories.",
    parameters: WriteParams,
    execute: async (_id, params) => {
      if (params.content.length > MAX_WRITE_CHARS) {
        throw new Error(`Content is too large (${params.content.length} chars; max ${MAX_WRITE_CHARS})`);
      }
      const file = resolveInWorkspace(root, params.path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, params.content, "utf8");
      return text(JSON.stringify({ path: params.path, bytes: Buffer.byteLength(params.content) }));
    },
  };
}

function editTool(root: string): AgentTool<typeof EditParams> {
  return {
    name: "edit",
    label: "Edit File",
    description:
      "Replace exact text in a workspace file. old_string must occur once unless replace_all is true.",
    parameters: EditParams,
    execute: async (_id, params) => {
      const file = resolveInWorkspace(root, params.path);
      const content = await readFile(file, "utf8");
      if (!params.old_string) throw new Error("old_string must not be empty");
      const occurrences = content.split(params.old_string).length - 1;
      if (occurrences === 0) throw new Error("old_string was not found");
      if (occurrences > 1 && !params.replace_all) {
        throw new Error(`old_string occurs ${occurrences} times; provide more context or set replace_all`);
      }
      const next = params.replace_all
        ? content.split(params.old_string).join(params.new_string)
        : content.replace(params.old_string, params.new_string);
      await writeFile(file, next, "utf8");
      return text(JSON.stringify({ path: params.path, replacements: occurrences }));
    },
  };
}

function bashTool(root: string, tier: ShellTier): AgentTool<typeof BashParams> {
  // low: a PATH pointing at a whitelist of scripting/HTTP binaries only, so ssh,
  // tailscale, package managers and other host tooling are simply not there to call.
  // ponytail: no chroot/namespace; a known absolute path can still be executed. Real
  // isolation is a container/uid change, which is the `high` tier's job to grant.
  const lowPath = tier === "low" ? lowShellPath() : undefined;
  return {
    name: "bash",
    label: "Bash",
    description:
      "Run a bash command in the user's workspace. The command starts in the workspace and inherits a " +
      "minimal environment (no server secrets). This is a working directory, not a filesystem sandbox." +
      (tier === "low"
        ? " This agent is on the low shell tier: only scripting and HTTP tools are on the path; ssh, tailscale and package managers are not available."
        : ""),
    parameters: BashParams,
    execute: async (_id, params) => {
      await mkdir(root, { recursive: true });
      const timeout = Math.max(1_000, Math.min(120_000, Math.floor(params.timeout_ms ?? 30_000)));
      const proc = Bun.spawn(["bash", "--noprofile", "--norc", "-c", params.command], {
        cwd: root,
        env: {
          PATH: lowPath ?? process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
          HOME: root,
          LANG: process.env.LANG ?? "C.UTF-8",
          TERM: "dumb",
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const timer = setTimeout(() => proc.kill(), timeout);
      try {
        const [stdoutRaw, stderrRaw, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        const stdout = stdoutRaw.slice(0, MAX_OUTPUT_CHARS);
        const stderr = stderrRaw.slice(0, MAX_OUTPUT_CHARS);
        return text(
          JSON.stringify({
            exit_code: exitCode,
            stdout,
            stderr,
            truncated: stdoutRaw.length > MAX_OUTPUT_CHARS || stderrRaw.length > MAX_OUTPUT_CHARS,
          }),
        );
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export function createWorkspaceTools(root: string, shellTier: ShellTier = "low"): AgentTool[] {
  const files = [readTool(root), writeTool(root), editTool(root)];
  return shellTier === "off" ? files : [...files, bashTool(root, shellTier)];
}

export const WORKSPACE_INSTRUCTIONS = `# Two workspaces, two places
Files live in one of two places, and they are not interchangeable.

**Server workspace** — the assistant's own store for this user and agent, reached with the \`server_\` file tools (\`server_read\`, \`server_write\`, \`server_edit\`, \`server_bash\`). It persists across every harness and client this user talks to, so it is where anything meant to outlive the current chat goes: notes, scripts, generated files, work an autonomous run should find later. Paths are relative to its root, and \`server_bash\` starts there. \`server_bash\` is a working directory, not a sandbox: it can reach the rest of the server filesystem, so stay inside the workspace unless the task genuinely needs otherwise.

**Client workspace** — the end user's own machine, reached with the client's ordinary tools (file read/write/edit, shell, search) whose names carry no \`server_\` or \`mcp__\` prefix. It exists only when the client actually provides those tools; bot chats and the web UI often provide none, and the paths are meaningless on the server. Never assume a client path exists, never pass a server path to a client tool or a client path to a server tool.

Pick by audience: something the user should open on their own device goes to the client workspace; something for you, this user's memory, or a later autonomous run goes to the server workspace. When only the server workspace is available, say so instead of pretending a client file was written.`;

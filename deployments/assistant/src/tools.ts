import type { AgentTool } from "@mariozechner/pi-agent-core";
import { StringEnum, Type, type Static, type TSchema } from "@mariozechner/pi-ai";
import { MemoryError, type MemoryStore, type MemoryTarget } from "./memory.ts";
import { ANY_AGENT, type HandoffStore, type HandoffScope } from "./handoffs.ts";
import { SKILL_NAME, type SkillStore } from "./skills.ts";
import type { SessionStore } from "./sessions.ts";

/** Client tool names are rejected if they use either reserved prefix, so collisions cannot happen. */
export const SERVER_TOOL_PREFIX = "server_";
export const MCP_TOOL_PREFIX = "mcp__";

export function isServerToolName(name: string): boolean {
  return name.startsWith(SERVER_TOOL_PREFIX) || name.startsWith(MCP_TOOL_PREFIX);
}

/** Server tools are advertised to the model as `server_<name>`; client tools keep their names. */
export function namespaceServerTool<TParameters extends TSchema, TDetails>(
  tool: AgentTool<TParameters, TDetails>,
): AgentTool<TParameters, TDetails> {
  return { ...tool, name: `${SERVER_TOOL_PREFIX}${tool.name}` };
}

export const SkillReadParams = Type.Object({
  name: Type.String({ description: "Skill name, without .md" }),
});

const SkillWriteParams = Type.Object({
  name: Type.String({ description: "Skill name, without .md; lowercase letters, digits, '-' or '_'" }),
  content: Type.String({
    description: "Full markdown content; start with '# Title' and put the one-line purpose on the next line",
  }),
});

const SkillSearchParams = Type.Object({
  query: Type.String({ description: "Case-insensitive text to find in skill contents" }),
  limit: Type.Optional(Type.Number({ description: "Maximum results (default 10, max 50)" })),
});

const SkillDeleteParams = Type.Object({
  name: Type.String({ description: "Skill name, without .md" }),
});

const SkillImportParams = Type.Object({
  id: Type.String({ description: "Handoff id whose skill payload should be saved" }),
  name: Type.Optional(Type.String({ description: "Override the skill name" })),
});

type SkillReadParams = Static<typeof SkillReadParams>;
type SkillWriteParams = Static<typeof SkillWriteParams>;
type SkillSearchParams = Static<typeof SkillSearchParams>;
type SkillDeleteParams = Static<typeof SkillDeleteParams>;
type SkillImportParams = Static<typeof SkillImportParams>;

export function skillReadTool(store: SkillStore): AgentTool<typeof SkillReadParams> {
  return {
    name: "skill_read",
    label: "Skill Read",
    description: "Load one of this user's markdown skills by name.",
    parameters: SkillReadParams,
    execute: async (_toolCallId, params) => {
      const content = await store.read(params.name);
      if (content === null) return result({ success: false, error: `skill not found: ${params.name}` });
      return result({ success: true, name: params.name, content });
    },
  };
}

export function skillWriteTool(store: SkillStore): AgentTool<typeof SkillWriteParams> {
  return {
    name: "skill_write",
    label: "Skill Write",
    description:
      "Create or replace a markdown skill for this user. Skills live under users/<user>/skill/<name>.md " +
      "and appear in the system prompt index as their first body line.",
    parameters: SkillWriteParams,
    execute: async (_toolCallId, params) => {
      const written = await store.write(params.name, params.content);
      return result({ success: true, name: written.name, created: written.created, chars: params.content.length });
    },
  };
}

export function skillSearchTool(store: SkillStore): AgentTool<typeof SkillSearchParams> {
  return {
    name: "skill_search",
    label: "Skill Search",
    description: "Search this user's skills by content and return matching skill names with line snippets.",
    parameters: SkillSearchParams,
    execute: async (_toolCallId, params) => {
      const results = await store.search(params.query, params.limit ?? 10);
      return result({ success: true, query: params.query, results });
    },
  };
}

export function skillDeleteTool(store: SkillStore): AgentTool<typeof SkillDeleteParams> {
  return {
    name: "skill_delete",
    label: "Skill Delete",
    description: "Delete one of this user's skills.",
    parameters: SkillDeleteParams,
    execute: async (_toolCallId, params) => {
      const removed = await store.remove(params.name);
      return result(removed ? { success: true, name: params.name } : { success: false, error: "skill not found" });
    },
  };
}

export function skillImportTool(
  store: SkillStore,
  handoffStore: HandoffStore,
  scope: HandoffScope,
): AgentTool<typeof SkillImportParams> {
  return {
    name: "skill_import",
    label: "Skill Import",
    description:
      "Save the skill attached to a handoff addressed to this user and agent. Reading the handoff is not required.",
    parameters: SkillImportParams,
    execute: async (_toolCallId, params) => {
      const record = handoffStore.get(params.id, scope);
      if (!record) return result({ success: false, error: `handoff not found: ${params.id}` });
      if (!record.skill || !record.skillContent) {
        return result({ success: false, error: "handoff has no skill payload" });
      }
      const name = params.name?.trim() || record.skill;
      if (!SKILL_NAME.test(name)) return result({ success: false, error: `invalid skill name: ${name}` });
      const written = await store.write(name, record.skillContent);
      return result({
        success: true,
        name: written.name,
        created: written.created,
        from_handoff: record.id,
        source_user: record.sourceUserId,
      });
    },
  };
}

/** Stable first line of the block below; stored prompts are re-anchored on it when SOUL.md changes. */
export const SERVER_TOOL_HEADER = "# Which tools are yours and which belong to the harness";

export const SERVER_TOOL_INSTRUCTIONS = `${SERVER_TOOL_HEADER}
Two kinds of tool reach you, and their names tell you which is which. Do not confuse them, and never assume a name you see twice means the same thing: several harnesses also ship their own read, write, edit, and shell tools.

**\`${SERVER_TOOL_PREFIX}*\` and \`${MCP_TOOL_PREFIX}<server>_<tool>\` are yours: the server's global tools for your own workspace.** They run here, on this server, and they are the same in every client, every harness, and every conversation. They own your persistent state: memory, skills, handoffs, and the server workspace files (paths relative to that workspace, \`server_bash\` starting there). Their paths exist on the server, not on the user's device, and their state outlives the current chat, so use them for anything that has to survive the conversation or be shared with another agent or user. The \`server_\` set is \`server_memory\`, \`server_read\`, \`server_write\`, \`server_edit\`, \`server_bash\`, \`server_skill_*\`, \`server_session_recent\`, \`server_session_search\`, \`server_handoff_*\`, and the \`server_mcp_*\` tools that manage the agent's MCP servers; the MCP servers' own tools arrive as \`mcp__<server>_<tool>\`.

**Every other tool, with no \`server_\` or \`mcp__\` prefix, belongs to the harness the user is talking through.** Its paths, shell, files, and data live on the end user's machine, and it exists only in clients that supply tools at all (desktop and CLI harnesses do; bot chats and the web UI usually do not). Names like \`read\`, \`write\`, \`edit\`, \`bash\`, or \`grep\` are the harness's, not yours, even when a server tool has the same name behind the prefix. Never pass a server path to a harness tool or a harness path to a server tool, and never claim a harness write landed on the server or the reverse.

**Prefer the harness's tools by default.** When a harness tool can do the job, use it rather than the server equivalent: the user expects the work to happen on their own machine, in their own files. Reach for a \`server_\` tool when the task genuinely needs one — persistent state (memory, skills, handoffs, session history), something that must outlive this chat or be visible to another agent, or a capability the harness lacks. If the harness provides no tool for what you need and a server tool covers it, use the server tool and say which machine the work landed on.

Both prefixes are reserved: a client cannot shadow a server tool, and when a name appears twice the prefixed one is the server's. \`server_session_recent\` lists this user's last conversations (prose only, no tool traffic) and \`server_session_search\` searches the persisted history when the topic is not recent.`;

const OperationSchema = Type.Object({
  action: StringEnum(["add", "patch", "remove"] as const, {
    description: "add a new entry, patch a span inside one entry, or remove one entry",
  }),
  content: Type.Optional(Type.String({ description: "Entry text for add, or replacement text for patch" })),
  old_text: Type.Optional(
    Type.String({ description: "Short unique substring of the entry to patch/remove (or the whole entry)" }),
  ),
});

const MemoryParams = Type.Object({
  target: StringEnum(["memory", "user"] as const, {
    description: "memory = agent notes; user = user profile",
  }),
  action: StringEnum(["add", "patch", "remove", "batch"] as const, {
    description: "Single action, or batch to apply several operations to the same target atomically",
  }),
  content: Type.Optional(Type.String({ description: "Entry text for add, or replacement text for patch" })),
  old_text: Type.Optional(
    Type.String({ description: "Short unique substring of the entry to patch/remove (or the whole entry)" }),
  ),
  operations: Type.Optional(Type.Array(OperationSchema, { description: "Operations for action=batch" })),
});

type MemoryParams = Static<typeof MemoryParams>;

function result(value: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], details: {} };
}

export function memoryTool(store: MemoryStore): AgentTool<typeof MemoryParams> {
  return {
    name: "memory",
    label: "Memory",
    description:
      "Persist durable facts across conversations. target=memory is your own notes; target=user is the user profile. " +
      `Actions: add, patch (old_text + content), remove (old_text), or batch. Limits: memory ${store.limits.memory} chars, user ${store.limits.user} chars. ` +
      "Memory injected into the system prompt is a frozen snapshot; tool results always show the live state.",
    parameters: MemoryParams,
    execute: async (_toolCallId, params) => {
      const target = params.target as MemoryTarget;
      try {
        switch (params.action) {
          case "add":
            return result(await store.add(target, params.content ?? ""));
          case "patch":
            return result(await store.patch(target, params.old_text ?? "", params.content ?? ""));
          case "remove":
            return result(await store.remove(target, params.old_text ?? ""));
          case "batch":
            return result(await store.batch(target, params.operations ?? []));
        }
      } catch (error) {
        if (error instanceof MemoryError) {
          return result({ success: false, error: error.message, ...error.result });
        }
        throw error;
      }
    },
  };
}

const SessionSearchParams = Type.Object({
  query: Type.String({ description: "Case-insensitive text to find in past conversations" }),
  response_id: Type.Optional(Type.String({ description: "Restrict the search to one response id" })),
  conversation_id: Type.Optional(Type.String({ description: "Restrict the search to one conversation id" })),
  limit: Type.Optional(Type.Number({ description: "Maximum results (default 5, max 20)" })),
});

type SessionSearchParams = Static<typeof SessionSearchParams>;

export function sessionSearchTool(store: SessionStore, userHash: string): AgentTool<typeof SessionSearchParams> {
  return {
    name: "session_search",
    label: "Session Search",
    description:
      "Search this user's persisted past conversations, including conversations no longer in context. " +
      "Returns the best match with its surrounding messages (`context`), plus other matches with " +
      "response_id, conversation_id, timestamp, and a short snippet. Matches exact text first and " +
      "falls back to fuzzy matching (tolerates typos and word order). Use it to find the " +
      "conversation_id of a topic discussed earlier.",
    parameters: SessionSearchParams,
    execute: async (_toolCallId, params) => {
      const results = store.search(
        userHash,
        params.query,
        params.limit ?? 5,
        params.response_id,
        params.conversation_id,
      );
      const top = results[0];
      const context = top ? store.context(userHash, top.message_id) : [];
      return result({ success: true, query: params.query, results, context });
    },
  };
}

const SessionRecentParams = Type.Object({
  limit: Type.Optional(Type.Number({ description: "How many conversations to return (default 5, max 20)" })),
  conversation_id: Type.Optional(
    Type.String({ description: "Load this one conversation in full instead of the recent list" }),
  ),
});

type SessionRecentParams = Static<typeof SessionRecentParams>;

export function sessionRecentTool(store: SessionStore, userHash: string): AgentTool<typeof SessionRecentParams> {
  return {
    name: "session_recent",
    label: "Session Recent",
    description:
      "Return this user's last N conversations (newest first) with their conversation_id, timestamp, " +
      "and the user/assistant messages. Tool calls, tool results, and reasoning are stripped, so the " +
      "transcript reads the same regardless of which client or tools produced it. `truncated` marks a " +
      "transcript cut to the most recent messages; `document_path` (when present) is a workspace " +
      "markdown file with turns archived after compaction, readable with server_read. Use it to catch " +
      "up on what was discussed before, and pass conversation_id back here or to server_session_search " +
      "to dig further.",
    parameters: SessionRecentParams,
    execute: async (_toolCallId, params) => {
      if (params.conversation_id) {
        const conversation = store.conversation(userHash, params.conversation_id);
        if (!conversation) return result({ success: false, error: "conversation not found" });
        return result({ success: true, conversation });
      }
      const conversations = store.recent(userHash, params.limit ?? 5);
      return result({ success: true, conversations });
    },
  };
}

const HandoffSendParams = Type.Object({
  skill: Type.Optional(
    Type.String({ description: "Skill name to attach from this user's skills (sends its markdown)" }),
  ),
  target_agent: Type.Optional(
    Type.String({ description: "Agent id that should receive this handoff (same user)" }),
  ),
  target_user: Type.Optional(
    Type.String({ description: "User id that should receive this handoff (readable from any of their agents)" }),
  ),
  title: Type.String({ description: "Short title for the handoff" }),
  summary: Type.String({ description: "What the recipient needs to know, decide, or do" }),
  context: Type.Optional(Type.String({ description: "Findings, decisions, file paths, constraints, links" })),
  include_transcript: Type.Optional(
    Type.Boolean({ description: "Include recent source conversation as reference (default true)" }),
  ),
});

const HandoffInboxParams = Type.Object({
  status: Type.Optional(
    StringEnum(["pending", "read", "consumed", "all"] as const, { description: "Filter by status (default pending)" }),
  ),
  limit: Type.Optional(Type.Number({ description: "Maximum results (default 20, max 100)" })),
});

const HandoffReadParams = Type.Object({
  id: Type.String({ description: "Handoff id from the inbox" }),
  consume: Type.Optional(Type.Boolean({ description: "Mark consumed after reading (default true)" })),
});

type HandoffSendParams = Static<typeof HandoffSendParams>;
type HandoffInboxParams = Static<typeof HandoffInboxParams>;
type HandoffReadParams = Static<typeof HandoffReadParams>;

export function handoffSendTool(options: {
  store: HandoffStore;
  scope: HandoffScope;
  skills?: SkillStore;
  validAgents: string[];
  validUsers: string[];
  sourceResponseId?: string | null;
  transcript: string;
}): AgentTool<typeof HandoffSendParams> {
  const { scope } = options;
  return {
    name: "handoff_send",
    label: "Handoff Send",
    description:
      `Hand context to another agent (same user) or another user (readable from any of their agents). ` +
      `Agent targets: ${options.validAgents.join(", ") || "none"}. ` +
      "Use server_handoff_inbox/server_handoff_read to receive. Handoffs are scoped to this user's id.",
    parameters: HandoffSendParams,
    execute: async (_toolCallId, params) => {
      const targetAgent = params.target_agent?.trim() ?? "";
      const targetUser = params.target_user?.trim() ?? "";
      const title = params.title.trim();
      const summary = params.summary.trim();
      if (!title || !summary) return result({ success: false, error: "title and summary are required" });
      if (Boolean(targetAgent) === Boolean(targetUser)) {
        return result({ success: false, error: "set exactly one of target_agent or target_user" });
      }

      const kind = targetAgent ? "agent" : "user";
      if (targetAgent) {
        if (targetAgent === scope.agent) return result({ success: false, error: "cannot hand off to the same agent" });
        if (!options.validAgents.includes(targetAgent)) {
          return result({
            success: false,
            error: `unknown target agent; available: ${options.validAgents.join(", ")}`,
          });
        }
      } else {
        if (targetUser === scope.userId) return result({ success: false, error: "cannot hand off to yourself" });
        if (!options.validUsers.includes(targetUser)) {
          return result({ success: false, error: "unknown target user" });
        }
      }

      let skill: string | null = null;
      let skillContent: string | null = null;
      if (params.skill) {
        const name = params.skill.trim();
        if (!SKILL_NAME.test(name)) return result({ success: false, error: `invalid skill name: ${name}` });
        const content = options.skills ? await options.skills.read(name) : null;
        if (content === null) return result({ success: false, error: `skill not found: ${name}` });
        skill = name;
        skillContent = content;
      }

      const record = options.store.create({
        kind,
        sourceUserId: scope.userId,
        sourceUserHash: scope.userHash,
        targetUserId: targetAgent ? scope.userId : targetUser,
        targetUserHash: targetAgent ? scope.userHash : null,
        sourceAgent: scope.agent,
        targetAgent: targetAgent || ANY_AGENT,
        title,
        summary,
        context: params.context,
        transcript: params.include_transcript === false ? "" : options.transcript,
        sourceResponseId: options.sourceResponseId,
        skill,
        skillContent,
      });
      return result({
        success: true,
        handoff: {
          id: record.id,
          kind: record.kind,
          target_user: record.targetUserId,
          target_agent: record.targetAgent,
          skill: record.skill,
          title: record.title,
          status: record.status,
          created_at: record.createdAt,
        },
      });
    },
  };
}

export function handoffInboxTool(
  store: HandoffStore,
  scope: HandoffScope,
): AgentTool<typeof HandoffInboxParams> {
  return {
    name: "handoff_inbox",
    label: "Handoff Inbox",
    description:
      "List handoffs addressed to the current user and agent, from other agents or other users. " +
      "Use server_handoff_read to load one; reading consumes it by default.",
    parameters: HandoffInboxParams,
    execute: async (_toolCallId, params) => {
      const status = params.status ?? "pending";
      const handoffs = store.list(scope, status, params.limit ?? 20);
      return result({ success: true, status, handoffs });
    },
  };
}

export function handoffReadTool(
  store: HandoffStore,
  scope: HandoffScope,
): AgentTool<typeof HandoffReadParams> {
  return {
    name: "handoff_read",
    label: "Handoff Read",
    description:
      "Read one handoff addressed to the current user and agent, including summary, context, and " +
      "optional source transcript. Marks it read and, by default, consumed.",
    parameters: HandoffReadParams,
    execute: async (_toolCallId, params) => {
      const record = store.get(params.id, scope);
      if (!record) return result({ success: false, error: `handoff not found: ${params.id}` });
      store.markRead(record.id, scope);
      if (params.consume !== false) store.consume(record.id, scope);
      return result({ success: true, handoff: record });
    },
  };
}

export function handoffInstructions(agentId: string, targets: string[], pending: number): string {
  const targetText = targets.length ? targets.join(", ") : "none";
  return `# Handoffs
You are agent \`${agentId}\`. Pending handoffs: ${pending}. Other agents: ${targetText}.
Use \`server_handoff_send\` to pass research or context to another agent (same user) by setting \`target_agent\`, or to another user by setting \`target_user\`. A user-to-user handoff lands in the recipient's global inbox, readable from any of their agents. The recipient reads it with \`server_handoff_inbox\` and \`server_handoff_read\`. Handoffs belong to the recipient's user id; agent-to-agent rows also name the target agent.`;
}

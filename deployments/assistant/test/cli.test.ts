import { afterEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAgentOverrides } from "../src/agent-config.ts";
import { HandoffStore } from "../src/handoffs.ts";
import { SessionStore } from "../src/sessions.ts";

const dirs: string[] = [];

async function basedir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "assistant-cli-"));
  dirs.push(dir);
  return dir;
}

async function cli(args: string[], base: string): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn(["bun", "run", "cli.ts", ...args], {
    cwd: process.cwd(),
    env: { ...process.env, BASEDIR: base },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out, err };
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("agent CLI", () => {
  it("creates, configures, lists and removes an agent", async () => {
    const base = await basedir();
    const agentDir = join(base, "agent", "research");

    expect((await cli(["list"], base)).out).toContain("no agents");

    const created = await cli(["new", "research", "--model", "research:cloud", "--allow", "alice"], base);
    expect(created.code).toBe(0);
    expect(created.out).toContain("created research");
    expect(await readFile(join(agentDir, "mcp.example.json"), "utf8")).toContain("mcpServers");

    expect((await cli(["set", "research", "maxTokens", "16384"], base)).code).toBe(0);
    expect((await cli(["set", "research", "maxTokens", "0"], base)).code).toBe(1);
    expect((await cli(["set", "research", "maxInputTokens", "1234"], base)).code).toBe(0);
    expect((await cli(["set", "research", "compactionThreshold", "0.5"], base)).code).toBe(0);
    expect((await cli(["set", "research", "apiKey", "super-secret"], base)).code).toBe(0);
    expect((await cli(["set", "research", "reasoningEffort", "high"], base)).code).toBe(0);
    expect((await cli(["set", "research", "vision", "true"], base)).code).toBe(0);
    expect((await cli(["set", "research", "memoryLimit", "4000"], base)).code).toBe(0);
    expect((await cli(["set", "research", "userLimit", "900"], base)).code).toBe(0);
    expect((await cli(["set", "research", "memoryLimit", "0"], base)).code).toBe(1);
    expect((await cli(["set", "research", "vision", "yes"], base)).code).toBe(1);
    expect((await cli(["set", "research", "allowedReasoningEfforts", "low,high,none"], base)).code).toBe(0);
    expect((await cli(["set", "research", "shell", "low"], base)).code).toBe(0);
    expect((await cli(["set", "research", "shell", "full"], base)).code).toBe(1);
    expect((await cli(["set", "research", "tools.allow", "memory,skill_*"], base)).code).toBe(0);
    expect((await cli(["set", "research", "tools.deny", "bash"], base)).code).toBe(0);
    expect((await cli(["set", "research", "tools.mcpDeny", "dokploy"], base)).code).toBe(0);
    expect((await cli(["allow", "research", "bob"], base)).code).toBe(0);
    expect((await cli(["deny", "research", "mallory"], base)).code).toBe(0);

    const config = loadAgentOverrides(agentDir);
    expect(config).toMatchObject({
      model: "research:cloud",
      maxTokens: 16_384,
      maxInputTokens: 1234,
      compactionThreshold: 0.5,
      allowedUsers: ["alice", "bob"],
      deniedUsers: ["mallory"],
      reasoningEffort: "high",
      vision: true,
      memoryLimit: 4_000,
      userLimit: 900,
      allowedReasoningEfforts: ["low", "high", "off"],
      shell: "low",
      tools: { allow: ["memory", "skill_*"], deny: ["bash"], mcpDeny: ["dokploy"] },
    });
    expect((await cli(["unset", "research", "tools.deny"], base)).code).toBe(0);
    expect(loadAgentOverrides(agentDir).tools).toEqual({ allow: ["memory", "skill_*"], mcpDeny: ["dokploy"] });
    expect((await cli(["unset", "research", "tools.allow"], base)).code).toBe(0);
    expect((await cli(["unset", "research", "tools.mcpDeny"], base)).code).toBe(0);
    expect(loadAgentOverrides(agentDir).tools).toBeUndefined();
    expect((await cli(["set", "research", "tools.bogus", "x"], base)).code).toBe(1);
    expect(config.apiKey).toBe("super-secret");

    const shown = await cli(["show", "research"], base);
    expect(shown.out).toContain("model: research:cloud");
    expect(shown.out).toContain("shell: low");
    expect(shown.out).toContain("reasoningEffort: high");
    expect(shown.out).toContain("vision: true");
    expect(shown.out).not.toContain("super-secret");
    expect(shown.out).toContain("***");

    const listed = await cli(["list"], base);
    expect(listed.out).toContain("research");
    expect((await cli(["validate"], base)).code).toBe(0);

    await writeFile(join(agentDir, "mcp.json"), "{");
    const badMcp = await cli(["validate"], base);
    expect(badMcp.code).toBe(1);
    expect(badMcp.err).toContain("invalid JSON");

    expect((await cli(["remove", "research"], base)).code).toBe(1);
    expect((await cli(["remove", "research", "--yes"], base)).code).toBe(0);
  });

  it("renames an agent and updates SOUL.md and session state", async () => {
    const base = await basedir();
    const created = await cli(["new", "research", "--soul", "You are research. Stay terse."], base);
    expect(created.code).toBe(0);
    const agentDir = join(base, "agent", "research");
    const store = new SessionStore(join(agentDir, "sessions.db"));
    store.save({
      responseId: "resp_1",
      conversationId: "conv_1",
      userHash: "hash",
      agentId: "research",
      createdAt: 1,
      systemPrompt: "sys",
      response: {},
      messages: [],
      replay: false,
    });
    store.close();
    const handoffs = new HandoffStore(join(base, "handoffs.db"));
    handoffs.create({
      kind: "agent",
      sourceUserId: "alice",
      sourceUserHash: "hash",
      targetUserId: "alice",
      targetUserHash: "hash",
      sourceAgent: "research",
      targetAgent: "research",
      title: "note",
      summary: "pending for research",
    });
    handoffs.close();

    const renamed = await cli(["rename", "research", "advisor"], base);
    expect(renamed.code).toBe(0);
    expect(renamed.out).toContain("renamed research -> advisor");
    expect(renamed.out).not.toContain("SOUL.md updated");

    const newDir = join(base, "agent", "advisor");
    expect(existsSync(join(agentDir, "SOUL.md"))).toBe(false);
    // Default: SOUL.md is moved as-is, the user decides whether to rewrite it.
    expect(await readFile(join(newDir, "SOUL.md"), "utf8")).toBe("You are research. Stay terse.");

    const after = new SessionStore(join(newDir, "sessions.db"));
    expect(after.get("resp_1", "hash")?.agentId).toBe("advisor");
    after.close();

    const handoffsAfter = new HandoffStore(join(base, "handoffs.db"));
    const scope = { userId: "alice", userHash: "hash", agent: "advisor" };
    expect(handoffsAfter.countPending(scope)).toBe(1);
    expect(handoffsAfter.list(scope)[0]?.source_agent).toBe("advisor");
    handoffsAfter.close();

    await cli(["new", "temp", "--soul", "You are temp."], base);
    const withSoul = await cli(["rename", "temp", "tmp", "--update-soul"], base);
    expect(withSoul.code).toBe(0);
    expect(withSoul.out).toContain("SOUL.md updated");
    expect(await readFile(join(base, "agent", "tmp", "SOUL.md"), "utf8")).toBe("You are tmp.");

    expect((await cli(["rename", "advisor", "advisor"], base)).code).toBe(1);
    expect((await cli(["rename", "advisor", "bad:name"], base)).code).toBe(1);
    await cli(["new", "other"], base);
    expect((await cli(["rename", "advisor", "other"], base)).code).toBe(1);
    expect((await cli(["rename", "missing", "whatever"], base)).code).toBe(1);
  });

  it("prints the resolved BASEDIR paths", async () => {
    const base = await basedir();
    const result = await cli(["path"], base);
    expect(result.code).toBe(0);
    expect(result.out).toContain(base);
    expect(result.out).toContain(join(base, "agent"));
  });
});

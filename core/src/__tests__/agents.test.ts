import { beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { addAgent, agentsPath, identifyAgent, readAgents, removeAgent } from "../agents.js";

let path: string;

beforeEach(async () => {
  path = join(await mkdtemp(join(tmpdir(), "shotoku-agents-test-")), "agents.json");
});

describe("agent tokens", () => {
  it("identifies an agent by the token it was given", async () => {
    const claude = await addAgent(path, "claude-code");
    const billing = await addAgent(path, "billing-agent");
    const agents = await readAgents(path);

    expect(identifyAgent(claude, agents)).toBe("claude-code");
    expect(identifyAgent(billing, agents)).toBe("billing-agent");
  });

  it("identifies nobody for a wrong, empty or missing token", async () => {
    const token = await addAgent(path, "claude-code");
    const agents = await readAgents(path);

    for (const wrong of [undefined, "", "claude-code", `${token}x`, token.slice(0, -1), token.toUpperCase()]) {
      expect(identifyAgent(wrong, agents)).toBeUndefined();
    }
  });

  /** Whoever reads the file must not be able to act as an agent. */
  it("stores a hash, never the token", async () => {
    const token = await addAgent(path, "claude-code");
    expect(await readFile(path, "utf8")).not.toContain(token);
  });

  it("does not accept the stored hash as a token", async () => {
    await addAgent(path, "claude-code");
    const agents = await readAgents(path);
    expect(identifyAgent(agents[0]?.tokenHash, agents)).toBeUndefined();
  });

  it("stops identifying an agent once it is removed", async () => {
    const token = await addAgent(path, "claude-code");
    expect(await removeAgent(path, "claude-code")).toBe(true);
    expect(await removeAgent(path, "claude-code")).toBe(false);
    expect(identifyAgent(token, await readAgents(path))).toBeUndefined();
  });

  it("refuses a second agent with the same name, so a token is never replaced by accident", async () => {
    const token = await addAgent(path, "claude-code");
    await expect(addAgent(path, "claude-code")).rejects.toThrow(/already/);
    expect(identifyAgent(token, await readAgents(path))).toBe("claude-code");
  });

  it.each(["", "Claude Code", "../x", "a".repeat(65), "-x"])("refuses the name %j", async (name) => {
    await expect(addAgent(path, name)).rejects.toThrow(/name/);
  });

  it("reads no agents when there is no file", async () => {
    expect(await readAgents(path)).toEqual([]);
  });

  /** A damaged file must stop the server, not quietly identify nobody or anybody. */
  it.each(["{ nope", "[]", '{"version":2,"agents":[]}', '{"version":1,"agents":[{"name":"x"}]}'])(
    "refuses a file it does not understand: %s",
    async (raw) => {
      await writeFile(path, raw, "utf8");
      await expect(readAgents(path)).rejects.toThrow(/agents file/i);
    },
  );

  it.skipIf(platform() === "win32")("writes a file only its owner can read", async () => {
    await addAgent(path, "claude-code");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it("lives in the Shotoku home unless SHOTOKU_AGENTS says otherwise", () => {
    expect(agentsPath("/srv/shotoku", {})).toBe(join("/srv/shotoku", "agents.json"));
    expect(agentsPath("/srv/shotoku", { SHOTOKU_AGENTS: path })).toBe(path);
  });
});

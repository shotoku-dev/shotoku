import { beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runDoctor, verdictOf, type DoctorReport, type Subject } from "../doctor/check.js";
import { CANNOT_LOCK, lockFolder } from "./lock-folder.js";

const KEY = "sk-this-value-must-never-be-printed";

let root: string;
let home: string;
let shotokuHome: string;
let cwd: string;

/** A machine set up as docs/guides/mcp.md says: one Shotoku home, one upstream. */
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "shotoku-doctor-check-")));
  home = join(root, "user");
  cwd = join(root, "project");
  shotokuHome = join(root, "shotoku-home");
  await mkdir(join(shotokuHome, "data"), { recursive: true });
  await mkdir(home);
  await mkdir(cwd);
  await writeFile(join(shotokuHome, "policy.yaml"), "rules: []\n", "utf8");
  await writeFile(join(shotokuHome, "data", "decisions.jsonl"), "", "utf8");
  await writeFile(
    join(shotokuHome, "upstreams.json"),
    JSON.stringify({ mcpServers: { bank: { command: "bank-mcp", args: [KEY], env: { BANK_KEY: KEY } } } }),
    "utf8",
  );
});

function shotokuServer(extraEnv: Record<string, string> = {}): Record<string, unknown> {
  return {
    command: "npx",
    args: ["-y", "shotoku-mcp"],
    env: {
      SHOTOKU_HOME: shotokuHome,
      SHOTOKU_MCP_UPSTREAMS: join(shotokuHome, "upstreams.json"),
      ...extraEnv,
    },
  };
}

async function writeClaudeCode(config: unknown): Promise<void> {
  await writeFile(join(home, ".claude.json"), JSON.stringify(config), "utf8");
}

/** Every folder a test makes lies in one its own user can move. This stands in for one that does not. */
const NOT_REPLACEABLE = async (): Promise<undefined> => undefined;

const doctor = (
  options: { readonly env?: Record<string, string>; readonly policy?: string; readonly ledger?: string; readonly upstreams?: string } = {},
  replaceable?: typeof NOT_REPLACEABLE,
): Promise<DoctorReport> => {
  const { env = {}, ...flags } = options;
  // SHOTOKU_HOME: without it, a shell that points nowhere falls back to the
  // real ~/.shotoku of whoever runs the tests.
  return runDoctor({ home, cwd, env: { SHOTOKU_HOME: join(root, "nothing-here"), ...env }, ...flags }, replaceable);
};

const reach = (report: DoctorReport, subject: Subject): string[] =>
  report.findings.filter((f) => f.subject === subject).map((f) => f.reach);
const paths = (report: DoctorReport, subject: Subject): (string | undefined)[] =>
  report.findings.filter((f) => f.subject === subject).map((f) => f.path);

describe("runDoctor", () => {
  it("finds everything within reach on the setup the docs describe", async () => {
    await writeClaudeCode({ mcpServers: { shotoku: shotokuServer() } });

    const report = await doctor();

    expect(reach(report, "Upstream keys")).toEqual(["reachable"]);
    expect(reach(report, "Policy")).toEqual(["reachable"]);
    expect(reach(report, "Ledger")).toEqual(["reachable"]);
    expect(verdictOf(report)).toBe("not_enforced");
  });

  it("names servers and variables, never a value", async () => {
    await writeClaudeCode({ mcpServers: { shotoku: shotokuServer({ SHOTOKU_RECEIPT_SECRET: KEY }) } });

    const text = JSON.stringify(await doctor({ env: { SHOTOKU_TELEGRAM_BOT_TOKEN: KEY } }));

    expect(text).toContain("bank (BANK_KEY)");
    expect(text).toContain("SHOTOKU_RECEIPT_SECRET");
    expect(text).toContain("SHOTOKU_TELEGRAM_BOT_TOKEN");
    expect(text).not.toContain(KEY);
  });

  /** The agent host sets SHOTOKU_HOME; the shell usually does not. */
  it("checks the files the MCP server uses, not only this shell's", async () => {
    await writeClaudeCode({ mcpServers: { shotoku: shotokuServer() } });

    const report = await doctor();

    expect(paths(report, "Policy")).toEqual([join(shotokuHome, "policy.yaml")]);
    expect(paths(report, "Ledger")).toEqual([join(shotokuHome, "data", "decisions.jsonl")]);
  });

  it("also checks a ledger this shell points at", async () => {
    await writeClaudeCode({ mcpServers: { shotoku: shotokuServer() } });
    const other = join(cwd, "other.jsonl");
    await writeFile(other, "", "utf8");

    const report = await doctor({ env: { SHOTOKU_LEDGER: other } });

    expect(paths(report, "Ledger")).toContain(other);
    expect(paths(report, "Ledger")).toContain(join(shotokuHome, "data", "decisions.jsonl"));
  });

  /**
   * Found on a real machine: a policy.yaml lying in the user's home was checked
   * instead of the one in SHOTOKU_HOME, because the doctor resolved the entry
   * as if its server started there.
   */
  it.each([".claude.json", join("AppData", "Roaming", "Claude", "claude_desktop_config.json")])(
    "is not misled by a stray policy in the user's home (%s)",
    async (config) => {
      await writeFile(join(home, "policy.yaml"), "rules: []\n", "utf8");
      await mkdir(dirname(join(home, config)), { recursive: true });
      await writeFile(join(home, config), JSON.stringify({ mcpServers: { shotoku: shotokuServer() } }), "utf8");

      expect(paths(await doctor(), "Policy")).toEqual([join(shotokuHome, "policy.yaml")]);
    },
  );

  /** Claude Code starts its servers in the project, whose own config then wins. */
  it("follows the project's shotoku.config.json for a Claude Code server", async () => {
    await writeClaudeCode({ mcpServers: { shotoku: shotokuServer() } });
    await writeFile(join(cwd, "shotoku.config.json"), JSON.stringify({ policyPath: "mine.yaml" }), "utf8");
    await writeFile(join(cwd, "mine.yaml"), "rules: []\n", "utf8");

    expect(paths(await doctor(), "Policy")).toEqual([join(cwd, "mine.yaml")]);
  });

  it("does not list a default policy nothing points at", async () => {
    await writeClaudeCode({ mcpServers: { shotoku: shotokuServer() } });
    const ledger = join(cwd, "other.jsonl");
    await writeFile(ledger, "", "utf8");

    const report = await doctor({ env: { SHOTOKU_LEDGER: ledger } });

    expect(paths(report, "Policy")).toEqual([join(shotokuHome, "policy.yaml")]);
  });

  it("finds a Shotoku server registered for one Claude Code project", async () => {
    await writeClaudeCode({ projects: { [cwd]: { mcpServers: { gate: shotokuServer() } } } });
    expect(reach(await doctor(), "Upstream keys")).toEqual(["reachable"]);
  });

  it("finds a Shotoku server in the project's .mcp.json", async () => {
    await writeFile(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { gate: shotokuServer() } }), "utf8");
    expect(reach(await doctor(), "Upstream keys")).toEqual(["reachable"]);
  });

  it("reports secrets in the environment and in the host config", async () => {
    await writeClaudeCode({ mcpServers: { shotoku: shotokuServer({ SHOTOKU_RECEIPT_SECRET: KEY }) } });

    const report = await doctor({ env: { SHOTOKU_TELEGRAM_BOT_TOKEN: KEY } });

    expect(reach(report, "Secrets")).toEqual(["reachable", "reachable"]);
  });

  it("names the secret that signs webhook posts", async () => {
    const report = await doctor({ env: { SHOTOKU_WEBHOOK_SECRET: KEY } });
    const text = JSON.stringify(report);
    expect(text).toContain("SHOTOKU_WEBHOOK_SECRET: the agent can forge the answers posted to your application.");
    expect(text).not.toContain(KEY);
  });

  it("does not report an empty secret", async () => {
    await writeClaudeCode({ mcpServers: { shotoku: shotokuServer() } });
    const report = await doctor({ env: { SHOTOKU_RECEIPT_SECRET: " " } });
    expect(reach(report, "Secrets")).toEqual(["out_of_reach"]);
  });

  /** Looking in the wrong place must never read as "you are safe". */
  it("is incomplete, not fine, when it finds no Shotoku files", async () => {
    const report = await doctor();

    expect(reach(report, "Policy")).toEqual(["unknown"]);
    expect(reach(report, "Ledger")).toEqual(["unknown"]);
    expect(reach(report, "Upstream keys")).toEqual(["unknown"]);
    expect(verdictOf(report)).toBe("incomplete");
  });

  it("says so when a host config cannot be parsed", async () => {
    await writeFile(join(home, ".claude.json"), "{ not json", "utf8");
    const report = await doctor();
    expect(reach(report, "Host config")).toEqual(["unknown"]);
    expect(paths(report, "Host config")).toEqual([join(home, ".claude.json")]);
  });

  it("still calls an upstreams file with broken JSON reachable", async () => {
    await writeFile(join(shotokuHome, "upstreams.json"), "{ not json", "utf8");
    const report = await doctor({ upstreams: join(shotokuHome, "upstreams.json") });
    expect(reach(report, "Upstream keys")).toEqual(["reachable"]);
  });

  it.skipIf(CANNOT_LOCK)("passes when this user cannot open Shotoku's folder", async () => {
    const unlock = await lockFolder(shotokuHome);
    const files = {
      policy: join(shotokuHome, "policy.yaml"),
      ledger: join(shotokuHome, "data", "decisions.jsonl"),
      upstreams: join(shotokuHome, "upstreams.json"),
    };
    try {
      const report = await doctor(files, NOT_REPLACEABLE);

      expect(report.findings.map((f) => f.reach)).toEqual(Array(4).fill("out_of_reach"));
      expect(verdictOf(report)).toBe("out_of_reach");

      // The same lock in a folder of the agent's is worth nothing.
      expect(reach(await doctor(files), "Policy")).toEqual(["reachable"]);
    } finally {
      await unlock();
    }
  });
});

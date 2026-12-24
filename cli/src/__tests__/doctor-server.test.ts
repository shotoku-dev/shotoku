import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDoctor, verdictOf, type DoctorReport } from "../doctor/check.js";
import { formatDoctor } from "../doctor/format.js";
import { CANNOT_LOCK, lockFolder } from "./lock-folder.js";

/** Doctor, on a machine whose agent reaches Shotoku at an address. */

const TOKEN = "shk_this-token-must-never-be-printed";
const NOT_REPLACEABLE = async (): Promise<undefined> => undefined;

let home: string;
let cwd: string;
let guarded: string;
let server: Server;
let url: string;
let files: { subject: string; path: string }[];
let answer: { status: number; body: unknown } | undefined;

beforeEach(async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "shotoku-doctor-server-")));
  home = join(root, "user");
  cwd = join(root, "project");
  guarded = join(root, "guarded");
  await Promise.all([home, cwd, guarded].map((folder) => mkdir(folder)));

  files = [
    ["Upstream keys", "upstreams.json"],
    ["Policy", "policy.yaml"],
    ["Ledger", "decisions.jsonl"],
    ["Agent tokens", "agents.json"],
    ["Program", "index.js"],
  ].map(([subject = "", name = ""]) => ({ subject, path: join(guarded, name) }));
  await Promise.all(files.map(({ path }) => writeFile(path, "{}", "utf8")));

  answer = undefined;
  server = createServer((req, res) => {
    const known = req.url === "/status" && req.headers.authorization === `Bearer ${TOKEN}`;
    const { status, body } = answer ?? (known ? { status: 200, body: { files } } : { status: 401, body: {} });
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
});

afterEach(() => new Promise((resolve) => server.close(resolve)));

const byAddress = (token = TOKEN) => ({ type: "http", url, headers: { Authorization: `Bearer ${token}` } });

async function doctor(entry: unknown, env: Record<string, string> = {}): Promise<DoctorReport> {
  await writeFile(join(home, ".claude.json"), JSON.stringify({ mcpServers: { shotoku: entry } }), "utf8");
  return runDoctor({ home, cwd, env: { SHOTOKU_HOME: join(home, "nothing-here"), ...env } }, NOT_REPLACEABLE);
}
const subjects = (report: DoctorReport) => report.findings.map((f) => `${f.subject}: ${f.reach}`);

describe("doctor with a running server", () => {
  it("finds every file within reach when the server runs as the agent's own user", async () => {
    const report = await doctor(byAddress());
    expect(subjects(report)).toEqual([
      "Upstream keys: reachable",
      "Policy: reachable",
      "Ledger: reachable",
      "Agent tokens: reachable",
      "Program: reachable",
      "Secrets: out_of_reach",
    ]);
    expect(formatDoctor(report)).not.toContain(TOKEN);
  });

  it.skipIf(CANNOT_LOCK)("passes when the server's files are closed to this user", async () => {
    const unlock = await lockFolder(guarded);
    try {
      const report = await doctor(byAddress());
      expect(new Set(report.findings.map((f) => f.reach))).toEqual(new Set(["out_of_reach"]));
      expect(verdictOf(report)).toBe("out_of_reach");
    } finally {
      await unlock();
    }
  });

  it("still reports a copy of the keys this shell points at", async () => {
    const copy = join(cwd, "old-upstreams.json");
    await writeFile(copy, "{}", "utf8");
    const report = await doctor(byAddress(), { SHOTOKU_MCP_UPSTREAMS: copy });
    expect(report.findings.filter((f) => f.subject === "Upstream keys").map((f) => f.path)).toContain(copy);
  });

  it.each([
    ["a token kept in a variable", () => byAddress("${AGENT_KEY}"), { AGENT_KEY: TOKEN }],
    [
      "shotoku-mcp connect",
      () => ({ command: "shotoku-mcp", args: ["connect"], env: { SHOTOKU_URL: url, SHOTOKU_TOKEN: TOKEN } }),
      {},
    ],
  ])("follows %s", async (_name, entry, env) => {
    expect(subjects(await doctor(entry(), env))).toContain("Program: reachable");
  });

  /** None of these may read as a pass: nothing was checked. */
  it.each([
    ["does not know the token", { status: 401, body: {} }, /does not know/],
    ["is something else", { status: 200, body: { hello: "world" } }, /like a Shotoku server/],
    ["names no file", { status: 200, body: { files: [] } }, /like a Shotoku server/],
  ])("is incomplete when the server %s", async (_name, reply, reason) => {
    answer = reply;
    const report = await doctor(byAddress());
    expect(subjects(report)).toEqual(["Server: unknown", "Secrets: out_of_reach"]);
    expect(formatDoctor(report)).toMatch(reason);
    expect(verdictOf(report)).toBe("incomplete");
  });

  it("is incomplete when nothing is listening", async () => {
    await new Promise((resolve) => server.close(resolve));
    expect(formatDoctor(await doctor(byAddress()))).toContain("Start it with: shotoku-mcp serve");
  });

  it("is incomplete when the server wraps nothing", async () => {
    files = files.filter((file) => file.subject !== "Upstream keys");
    expect(subjects(await doctor(byAddress()))).toContain("Upstream keys: unknown");
  });
});

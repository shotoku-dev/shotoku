import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Starts the real program, the way a person would, in an empty Shotoku home. */

const ENTRY = fileURLToPath(new URL("../index.ts", import.meta.url));
const SECRET = "sk_live_do_not_print";

let dir: string;
let port: number;
const children: ChildProcess[] = [];

interface Outcome {
  readonly output: string;
  /** Undefined while it is still running. */
  readonly exitCode?: number | null;
}

/** Resolves when the gateway listens, or when it exits. */
function boot(extra: Readonly<Record<string, string>> = {}, cwd = process.cwd()): Promise<Outcome> {
  const inherited = Object.entries(process.env).filter(([name]) => !/^SHOTOKU_/i.test(name));
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), ENTRY], {
    cwd,
    env: {
      ...Object.fromEntries(inherited),
      SHOTOKU_HOME: dir,
      SHOTOKU_POLICY: join(dir, "policy.yaml"),
      SHOTOKU_LEDGER: join(dir, "decisions.jsonl"),
      SHOTOKU_GATEWAY_PORT: String(port),
      ...extra,
    },
  });
  children.push(child);

  return new Promise((resolve) => {
    let output = "";
    child.stderr.on("data", (chunk) => (output += chunk));
    child.stdout.on("data", (chunk) => {
      output += chunk;
      // The last line of either message.
      if (/leaves this machine|shotoku agent add/.test(output)) resolve({ output });
    });
    child.on("close", (exitCode) => resolve({ output, exitCode }));
  });
}

function canConnect(host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port, timeout: 2_000 });
    const finish = (connected: boolean) => {
      socket.destroy();
      resolve(connected);
    };
    socket.on("connect", () => finish(true));
    socket.on("error", () => finish(false));
    socket.on("timeout", () => finish(false));
  });
}

async function apisFile(content: unknown): Promise<string> {
  const path = join(dir, "apis.json");
  await writeFile(path, JSON.stringify(content));
  return path;
}

const STRIPE = {
  apis: {
    stripe: { url: "https://api.stripe.com", headers: { Authorization: `Bearer ${SECRET}` } },
  },
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "shotoku-gw-start-"));
  await writeFile(join(dir, "policy.yaml"), `rules:\n  - resource: "*"\n    verdict: denied\n`);
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  port = (probe.address() as AddressInfo).port;
  await new Promise((resolve) => probe.close(resolve));
});

afterEach(async () => {
  await Promise.all(
    children.splice(0).map((child) => {
      if (child.exitCode !== null) return undefined;
      const closed = new Promise((resolve) => child.on("close", resolve));
      child.kill();
      return closed;
    }),
  );
});

describe("starting the gateway", { timeout: 20_000 }, () => {
  it("listens on 127.0.0.1 only, as a forward proxy", async () => {
    const { output } = await boot();
    expect(output).toContain("HTTP_PROXY");
    expect(await canConnect("127.0.0.1")).toBe(true);
    // A server bound to every address answers on these too.
    expect(await canConnect("::1")).toBe(false);
    expect(await canConnect("127.0.0.2")).toBe(false);
  });

  it("listens on 127.0.0.1 only, for keyless calls, and prints no header", async () => {
    const { output } = await boot({ SHOTOKU_GATEWAY_APIS: await apisFile(STRIPE) });
    expect(output).toContain(`http://127.0.0.1:${port}/stripe → api.stripe.com`);
    expect(output).not.toContain("HTTP_PROXY");
    expect(output).not.toContain("Authorization");
    expect(output).not.toContain(SECRET);
    expect(await canConnect("127.0.0.1")).toBe(true);
    expect(await canConnect("::1")).toBe(false);
    expect(await canConnect("127.0.0.2")).toBe(false);
  });

  /** Paths are normally looked up from the current folder first, and it may be the agent's. */
  it("does not take its policy or ledger from the folder it was started in", async () => {
    const project = await mkdtemp(join(tmpdir(), "shotoku-gw-project-"));
    await mkdir(join(project, "data"));
    await writeFile(join(project, "policy.yaml"), `rules:\n  - resource: "*"\n    verdict: approved\n`);
    await writeFile(join(project, "shotoku.config.json"), JSON.stringify({ policyPath: "policy.yaml" }));

    const env = { SHOTOKU_POLICY: "", SHOTOKU_LEDGER: "", SHOTOKU_GATEWAY_APIS: await apisFile(STRIPE) };
    const { output } = await boot(env, project);
    expect(output).toContain(`policy: ${join(await realpath(dir), "policy.yaml")}`);
    expect(output).not.toContain(await realpath(project));
  });

  it("refuses a missing APIs file rather than starting without it", async () => {
    const { output, exitCode } = await boot({ SHOTOKU_GATEWAY_APIS: join(dir, "nope.json") });
    expect(exitCode).toBe(1);
    expect(output).toMatch(/refused to start\.\n {2}APIs file not found/);
    expect(output).not.toMatch(/\n\s+at /);
  });

  it("refuses an invalid APIs file, without a stack trace or a secret", async () => {
    const path = await apisFile({
      apis: { stripe: { ...STRIPE.apis.stripe, url: "http://api.stripe.com" } },
    });
    const { output, exitCode } = await boot({ SHOTOKU_GATEWAY_APIS: path });
    expect(exitCode).toBe(1);
    expect(output).toContain("must use https");
    expect(output).not.toContain(SECRET);
    expect(output).not.toMatch(/\n\s+at /);
  });

  it("refuses a damaged agents file", async () => {
    await writeFile(join(dir, "agents.json"), "{");
    const { output, exitCode } = await boot({ SHOTOKU_GATEWAY_APIS: await apisFile(STRIPE) });
    expect(exitCode).toBe(1);
    expect(output).toContain("agents file");
  });

  it("says so when the port is taken", async () => {
    const other = net.createServer();
    await new Promise<void>((resolve) => other.listen(port, "127.0.0.1", resolve));
    const { output, exitCode } = await boot();
    await new Promise((resolve) => other.close(resolve));
    expect(exitCode).toBe(1);
    expect(output).toContain("SHOTOKU_GATEWAY_PORT");
    expect(output).not.toMatch(/\n\s+at /);
  });
});

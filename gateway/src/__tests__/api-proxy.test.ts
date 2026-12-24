import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addAgent, approve, deny, removeAgent } from "@shotoku/core";
import { loadApis } from "../apis.js";
import type { GatewayConfig } from "../config.js";
import { createGatewayServer } from "../server.js";

const KEY = "sk_live_the_real_key";
const FORM = "application/x-www-form-urlencoded";

interface Received {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
}

interface Reply {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
}

let dir: string;
let config: GatewayConfig;
let token: string;
let port: number;
/** The fake API: what it received, what it answers, and `host` as in the policy. */
let received: Received[];
let answer: http.RequestListener;
let host: string;
const servers: http.Server[] = [];

function listen(server: http.Server): Promise<number> {
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
}

const policy = (yaml: string) => writeFile(config.policyPath, yaml);

/** Sets the configured APIs and starts a gateway for them. */
async function start(url = `http://${host}`, headers = { Authorization: `Bearer ${KEY}` }) {
  const apisFile = join(dir, "apis.json");
  await writeFile(apisFile, JSON.stringify({ apis: { stripe: { url, headers } } }));
  const agentsPath = join(dir, "agents.json");
  config = { ...config, keyless: { apis: await loadApis(apisFile), agentsPath } };
  port = await listen(createGatewayServer(config));
}

interface CallOptions {
  readonly method?: string;
  readonly headers?: http.OutgoingHttpHeaders;
  readonly body?: string | Buffer;
}

function call(path: string, options: CallOptions = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: options.method ?? "GET",
        headers: { authorization: `Bearer ${token}`, ...options.headers },
      },
      (res) => {
        let body = "";
        res.on("error", reject);
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    req.end(options.body);
  });
}

const refund = (body: string, headers: http.OutgoingHttpHeaders = {}) =>
  call("/stripe/v1/refunds", {
    method: "POST",
    headers: { "content-type": FORM, ...headers },
    body,
  });

/** Sends bytes as they are: Node's client would refuse to write some of these. */
function raw(text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => socket.write(text, "latin1"));
    let reply = "";
    socket.on("data", (chunk) => (reply += chunk));
    socket.on("close", () => resolve(reply));
    socket.on("error", reject);
  });
}

const rawCall = (requestLine: string, headers = "") =>
  raw(
    `${requestLine} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\n` +
      `${headers}Connection: close\r\n\r\n`,
  );

interface Entry {
  readonly decisionId: string;
  readonly request: Record<string, unknown> & { readonly context: Record<string, unknown> };
  readonly response: { readonly status: string };
}

/** The decisions in the ledger, as written. A policy change has its own record, left out here. */
async function ledger(): Promise<readonly Entry[]> {
  const text = await readFile(config.ledgerPath, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Entry & { readonly kind?: string })
    .filter((entry) => entry.kind !== "policy_change");
}

const LIMITED_REFUNDS = () => `
currency: USD
tools:
  - resource: "POST ${host}/v1/refunds"
    amount: amount
    currency: USD
    recipient: charge
rules:
  - resource: "GET *"
    verdict: approved
  - resource: "POST ${host}/v1/refunds"
    verdict: approved
    maxAmount: 500
defaultVerdict: pending_approval
`;

/** No limit on the rule: only the agent's daily budget stands in the way. */
const BUDGETED_REFUNDS = () => `
tools:
  - resource: "POST ${host}/v1/refunds"
    amount: amount
rules:
  - resource: "POST ${host}/v1/refunds"
    verdict: approved
budgets:
  - actor: "*"
    maxDailyAmount: 100
`;

const ALLOW_ALL = `rules:\n  - resource: "*"\n    verdict: approved\n`;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "shotoku-gw-keys-"));
  config = {
    policyPath: join(dir, "policy.yaml"),
    ledgerPath: join(dir, "decisions.jsonl"),
    port: 0,
    defaultActor: "gateway",
  };
  token = await addAgent(join(dir, "agents.json"), "billing-agent");

  received = [];
  answer = (_req, res) => res.end("ok from the API");
  const api = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      received.push({ method: req.method, url: req.url, headers: req.headers, body });
      answer(req, res);
    });
  });
  host = `127.0.0.1:${await listen(api)}`;
  await start();
});

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    }),
  );
});

describe("a keyless call", () => {
  it("is forwarded with the real key, and without the agent's token", async () => {
    await policy(ALLOW_ALL);
    const reply = await call("/stripe/v1/refunds?limit=3", {
      headers: { "x-shotoku-actor": "someone-else", "x-shotoku-note": "x", cookie: "a=1" },
    });

    expect(reply).toMatchObject({ status: 200, body: "ok from the API" });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ method: "GET", url: "/v1/refunds?limit=3", body: "" });
    expect(received[0]?.headers).toMatchObject({ authorization: `Bearer ${KEY}`, host });
    expect(received[0]?.headers).not.toHaveProperty("cookie");
    expect(JSON.stringify(received)).not.toMatch(/shk_|shotoku/i);
  });

  it("is recorded under the token's agent, with names and no values", async () => {
    await policy(ALLOW_ALL);
    await call("/stripe/v1/refunds?expand=secret_a", {
      method: "POST",
      headers: { "x-shotoku-actor": "someone-else", "content-type": FORM },
      body: "charge=secret_b&amount=5",
    });

    const [entry] = await ledger();
    expect(entry?.request).toMatchObject({
      actor: "billing-agent",
      action: "api_call",
      rail: "api",
      resource: `POST ${host}/v1/refunds`,
      context: {
        api: "stripe",
        method: "POST",
        host,
        path: "/v1/refunds",
        queryKeys: ["expand"],
        bodyKeys: ["charge", "amount"],
      },
    });
    expect(await readFile(config.ledgerPath, "utf8")).not.toMatch(/secret_|sk_live|shk_/);
  });

  it("accepts the token in X-Shotoku-Token, and forwards neither credential", async () => {
    await policy(ALLOW_ALL);
    await start(undefined, { "X-Api-Key": KEY } as never);
    const reply = await call("/stripe/v1", {
      headers: { authorization: "Bearer mine", "x-shotoku-token": token, "x-api-key": "mine" },
    });

    expect(reply.status).toBe(200);
    expect(received[0]?.headers).toMatchObject({ "x-api-key": KEY });
    expect(received[0]?.headers).not.toHaveProperty("authorization");
    expect(JSON.stringify(received)).not.toMatch(/mine|shk_/);
  });

  it("keeps the base path of the configured url in front", async () => {
    await policy(ALLOW_ALL);
    await start(`http://${host}/base/`);
    await call("/stripe/v1/x");
    await call("/stripe");

    expect(received.map(({ url }) => url)).toEqual(["/base/v1/x", "/base"]);
    expect((await ledger()).map(({ request }) => request["resource"])).toEqual([
      `GET ${host}/base/v1/x`,
      `GET ${host}/base`,
    ]);
  });

  it("sends the body bytes unchanged, chunked or not", async () => {
    await policy(ALLOW_ALL);
    const body = '{ "a" : "é",\n "b":1 }';
    await call("/stripe/v1/x", {
      method: "PUT",
      headers: { "content-type": "application/json", "transfer-encoding": "chunked" },
      body,
    });
    expect(received[0]?.body).toBe(body);
    expect(received[0]?.headers).toMatchObject({ "content-length": String(Buffer.byteLength(body)) });
    expect(received[0]?.headers).not.toHaveProperty("transfer-encoding");
  });

  it("passes a redirect back without following it", async () => {
    await policy(ALLOW_ALL);
    answer = (_req, res) => {
      res.writeHead(302, { location: `http://${host}/elsewhere` });
      res.end();
    };
    const reply = await call("/stripe/v1/x");

    expect(reply.status).toBe(302);
    expect(reply.headers.location).toBe(`http://${host}/elsewhere`);
    expect(received).toHaveLength(1);
  });

  it("does not pass the API's session cookies to the agent", async () => {
    await policy(ALLOW_ALL);
    answer = (_req, res) => {
      res.writeHead(200, { "set-cookie": ["session=opened-with-the-key"], "x-request-id": "r1" });
      res.end();
    };
    const reply = await call("/stripe/v1/x");
    expect(reply.headers).toMatchObject({ "x-request-id": "r1" });
    expect(reply.headers).not.toHaveProperty("set-cookie");
  });
});

describe("who is calling", () => {
  it.each([
    ["no token", { authorization: undefined }],
    ["an unknown token", { authorization: "Bearer shk_unknown" }],
    ["an actor name instead of a token", { authorization: undefined, "x-shotoku-actor": "billing-agent" }],
    ["the real key", { authorization: `Bearer ${KEY}` }],
    ["an unknown token beside a known one", { "x-shotoku-token": "shk_unknown" }],
  ])("refuses %s: nothing recorded, nothing forwarded", async (_label, headers) => {
    await policy(ALLOW_ALL);
    const { authorization, ...rest } = { authorization: `Bearer ${token}`, ...headers };
    const reply = await new Promise<Reply>((resolve, reject) => {
      http
        .get(
          {
            host: "127.0.0.1",
            port,
            path: "/stripe/v1",
            headers: { ...rest, ...(authorization ? { authorization } : {}) },
          },
          (res) => {
            res.resume();
            res.on("end", () =>
              resolve({ status: res.statusCode ?? 0, headers: res.headers, body: "" }),
            );
          },
        )
        .on("error", reject);
    });

    expect(reply.status).toBe(401);
    expect(received).toHaveLength(0);
    expect(await ledger()).toHaveLength(0);
  });

  it("answers 401 without waiting for the body", async () => {
    await policy(ALLOW_ALL);
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1",
        port,
        path: "/stripe/v1",
        method: "POST",
        headers: { "content-length": "1000000" },
      });
      req.on("error", reject);
      req.on("response", (res) => {
        resolve(res.statusCode);
        req.destroy();
      });
      req.write("only the beginning");
    });
    expect(status).toBe(401);
  });

  it("stops at once when the token is revoked", async () => {
    await policy(ALLOW_ALL);
    expect((await call("/stripe/v1")).status).toBe(200);
    await removeAgent(join(dir, "agents.json"), "billing-agent");
    expect((await call("/stripe/v1")).status).toBe(401);
    expect(received).toHaveLength(1);
  });

  it("fails closed when the agents file is damaged", async () => {
    await policy(ALLOW_ALL);
    await writeFile(join(dir, "agents.json"), '{"version":1,"agents":[{"name":');
    expect((await call("/stripe/v1")).status).toBe(503);
    expect(received).toHaveLength(0);
    expect(await ledger()).toHaveLength(0);
  });
});

describe("the URL authorized is the URL forwarded", () => {
  it.each([
    "/stripe/v1/public/../refunds",
    "/stripe/v1/public/%2e%2e/refunds",
    "/stripe/v1/public/..;/refunds",
    "/stripe/v1/public%2frefunds",
    "/stripe/v1/public/%252e%252e/refunds",
    "/stripe/v1//refunds",
    "/stripe/v1\\refunds",
    "/stripe/v1/%72efunds",
    "/stripe/v1/%zz",
    "/stripe/v1/refunds%00",
    "/stripe/../stripe/v1",
    "//evil.test/v1",
    "/stripe//evil.test/v1",
    "/stripe/v1#/refunds",
    "/%73tripe/v1",
    "/stripe/caf\u00e9",
  ])("refuses %s with 400, recorded nowhere and sent nowhere", async (path) => {
    await policy(ALLOW_ALL);
    expect(await rawCall(`GET ${path}`)).toMatch(/^HTTP\/1\.1 400 /);
    expect(received).toHaveLength(0);
    expect(await ledger()).toHaveLength(0);
  });

  it("forwards an accepted URL byte for byte", async () => {
    await policy(ALLOW_ALL);
    const path = "/v1/a%40b.com/caf%c3%a9:x/?q=%2F..%2f&expand[]=a//b";
    expect(await rawCall(`GET /stripe${path}`)).toMatch(/^HTTP\/1\.1 200 /);
    expect(received[0]?.url).toBe(path);
    expect((await ledger())[0]?.request["resource"]).toBe(
      `GET ${host}/v1/a%40b.com/caf%c3%a9:x/`,
    );
  });

  it("takes the host from the configuration, whatever the Host header says", async () => {
    await policy(ALLOW_ALL);
    await raw(
      `GET /stripe/v1 HTTP/1.1\r\nHost: evil.test\r\nX-Forwarded-Host: evil.test\r\n` +
        `Authorization: Bearer ${token}\r\nConnection: close\r\n\r\n`,
    );
    expect(received[0]?.headers.host).toBe(host);
    expect(JSON.stringify(received)).not.toContain("evil");
  });

  it("answers 404 for an API that is not configured", async () => {
    await policy(ALLOW_ALL);
    for (const path of ["/github/user", "/", "/constructor/v1", "/Stripe/v1"]) {
      expect((await call(path)).status).toBe(404);
    }
    expect(received).toHaveLength(0);
  });

  it.each([
    ["TRACE, which echoes the key back", "TRACE /stripe/v1", "", 405],
    ["a method override header", "POST /stripe/v1", "X-HTTP-Method-Override: DELETE\r\n", 400],
    ["the same with underscores", "POST /stripe/v1", "X_HTTP_METHOD_OVERRIDE: DELETE\r\n", 400],
    ["a path override header", "GET /stripe/v1", "X-Original-URL: /v1/refunds\r\n", 400],
    ["a method override in the query", "POST /stripe/v1?_method=DELETE", "", 400],
  ])("refuses %s", async (_label, requestLine, headers, status) => {
    await policy(ALLOW_ALL);
    expect(await rawCall(requestLine, headers)).toMatch(new RegExp(`^HTTP/1\\.1 ${status} `));
    expect(received).toHaveLength(0);
  });

  it("refuses a method override in a form", async () => {
    await policy(ALLOW_ALL);
    expect((await refund("_method=DELETE")).status).toBe(400);
    expect(received).toHaveLength(0);
  });
});

describe("the forward proxy, while keyless calls are on", () => {
  it("refuses an absolute URL, even with a token", async () => {
    await policy(ALLOW_ALL);
    expect(await rawCall(`GET http://${host}/v1/refunds`)).toMatch(/^HTTP\/1\.1 400 /);
    expect(await rawCall(`GET http://127.0.0.1:${port}/stripe/v1`)).toMatch(/^HTTP\/1\.1 400 /);
    expect(received).toHaveLength(0);
    expect(await ledger()).toHaveLength(0);
  });

  it("refuses an absolute URL without a token", async () => {
    await policy(ALLOW_ALL);
    const reply = await raw(
      `GET http://${host}/v1 HTTP/1.1\r\nHost: ${host}\r\nX-Shotoku-Actor: billing-agent\r\nConnection: close\r\n\r\n`,
    );
    expect(reply).toMatch(/^HTTP\/1\.1 401 /);
    expect(received).toHaveLength(0);
  });

  it("refuses CONNECT", async () => {
    await policy(ALLOW_ALL);
    expect(await rawCall(`CONNECT ${host}`)).toMatch(/^HTTP\/1\.1 405 /);
    expect(await ledger()).toHaveLength(0);
  });
});

describe("the policy on a keyless call", () => {
  it("allows reading without allowing making", async () => {
    await policy(`rules:\n  - resource: "GET ${host}/v1/*"\n    verdict: approved\ndefaultVerdict: denied\n`);
    expect((await call("/stripe/v1/refunds")).status).toBe(200);

    const reply = await refund("amount=5");
    expect(reply.status).toBe(403);
    expect(JSON.parse(reply.body)).toEqual({
      error: "blocked_by_shotoku",
      status: "denied",
      decisionId: expect.stringMatching(/^dec_/),
      summary: expect.any(String),
      hint: expect.stringContaining("final denial"),
      reasons: expect.any(Array),
    });
    expect(reply.headers["x-shotoku-status"]).toBe("denied");
    expect(received).toHaveLength(1);
  });

  it("checks the amount written in a form or in JSON", async () => {
    await policy(LIMITED_REFUNDS());
    const json = { "content-type": "application/json" };

    expect((await refund("charge=ch_1&amount=500")).status).toBe(200);
    expect((await refund('{"charge":"ch_1","amount":499.5}', json)).status).toBe(200);
    expect(JSON.parse((await refund("charge=ch_1&amount=501")).body).status).toBe("denied");
    expect(JSON.parse((await refund('{"amount":501}', json)).body).status).toBe("denied");

    expect(received).toHaveLength(2);
    expect((await ledger())[0]?.request).toMatchObject({ amount: 500, recipient: "ch_1" });
  });

  it("holds a limited call with no amount", async () => {
    await policy(LIMITED_REFUNDS());
    const reply = await refund("charge=ch_1");
    expect(reply.status).toBe(403);
    expect(JSON.parse(reply.body)).toMatchObject({
      status: "pending_approval",
      summary: expect.stringContaining("Amount unknown"),
    });
    expect(received).toHaveLength(0);
  });

  /** A budget counts only calls with an amount: hiding it must not be a way past. */
  it.each([
    ["a repeated form key", "amount=5&amount=100000", {}],
    ["a repeated JSON key", '{"amount":5,"amount":100000}', { "content-type": "application/json" }],
    ["JSON labelled as a form", '{"x":"&amount=5&","amount":100000}', {}],
    ["a body labelled as something else", "amount=5", { "content-type": "text/plain" }],
    ["a compressed body", "amount=5", { "content-encoding": "gzip" }],
    ["a content type that Connection removes", "amount=5", { connection: "content-type" }],
  ])("refuses a call with %s, where the policy reads the body", async (_label, body, headers) => {
    await policy(BUDGETED_REFUNDS());
    const reply = await refund(body, headers);
    expect(reply.status).toBe(400);
    expect(JSON.parse(reply.body).error).toBe("unreadable_body");
    expect(received).toHaveLength(0);
    expect(await ledger()).toHaveLength(0);

    // Written one way, the same call goes through and counts.
    expect((await refund("amount=5")).status).toBe(200);
    expect((await ledger())[0]?.request).toMatchObject({ amount: 5 });
  });

  it("refuses a call whose amount is also in the query", async () => {
    await policy(BUDGETED_REFUNDS());
    const reply = await call("/stripe/v1/refunds?amount=100000", {
      method: "POST",
      headers: { "content-type": FORM },
      body: "amount=5",
    });
    expect(reply.status).toBe(400);
    expect(received).toHaveLength(0);
  });

  it("forwards any body where the policy reads nothing from it", async () => {
    await policy(ALLOW_ALL);
    expect((await refund("amount=5&amount=6")).status).toBe(200);
  });

  it("reads the body with the content type the file configures", async () => {
    await start(undefined, { Authorization: `Bearer ${KEY}`, "Content-Type": FORM } as never);
    await policy(LIMITED_REFUNDS());
    const reply = await refund('{"amount":5}', { "content-type": "application/json" });
    expect(JSON.parse(reply.body).error).toBe("unreadable_body");
  });

  it("does not forward when the decision cannot be recorded", async () => {
    await policy(ALLOW_ALL);
    await writeFile(config.ledgerPath, "not a ledger\n");
    expect((await call("/stripe/v1")).status).toBe(500);
    expect(received).toHaveLength(0);
  });
});

describe("a human approval", () => {
  const HOLD = `rules:\n  - resource: "*"\n    verdict: pending_approval\n`;
  const JSON_BODY = '{"amount":900}';
  const ask = (path: string, options: CallOptions = {}) =>
    call(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON_BODY,
      ...options,
    });

  it("lets the exact same request through, once", async () => {
    await policy(HOLD);
    const held = await ask("/stripe/v1/refunds?a=1");
    const { status, decisionId, hint } = JSON.parse(held.body) as Record<string, string>;
    expect(held.status).toBe(403);
    expect(status).toBe("pending_approval");
    expect(hint).toMatch(/exact same request again/);
    expect(hint).toMatch(/within 900 seconds/);
    expect(hint).not.toMatch(/shotoku approve/);

    await approve(decisionId ?? "", { ledgerPath: config.ledgerPath });

    // Each differs from what the human saw, in one way.
    const others: readonly [string, CallOptions?][] = [
      ["/stripe/v1/refunds?a=2"],
      ["/stripe/v1/refunds"],
      ["/stripe/v1/refunds/?a=1"],
      ["/stripe/v1/refunds?a=1", { method: "PUT" }],
      ["/stripe/v1/refunds?a=1", { body: '{"amount":901}' }],
      ["/stripe/v1/refunds?a=1", { body: '{"amount":900 }' }],
      ["/stripe/v1/refunds?a=1", { headers: { "content-type": "text/plain" } }],
    ];
    for (const [path, options] of others) {
      expect((await ask(path, options)).status).toBe(403);
    }
    expect(received).toHaveLength(0);

    expect((await ask("/stripe/v1/refunds?a=1")).status).toBe(200);
    expect((await ask("/stripe/v1/refunds?a=1")).status).toBe(403);
    expect(received).toHaveLength(1);
  });

  it("is not redeemable by another agent", async () => {
    await policy(HOLD);
    const { decisionId } = JSON.parse((await ask("/stripe/v1")).body) as { decisionId: string };
    await approve(decisionId, { ledgerPath: config.ledgerPath });
    token = await addAgent(join(dir, "agents.json"), "other-agent");
    expect((await ask("/stripe/v1")).status).toBe(403);
    expect(received).toHaveLength(0);
  });

  it("is needed for a smaller amount too, once a human said no to the same charge", async () => {
    await policy(LIMITED_REFUNDS().replace("maxAmount: 500", "maxAmount: 500\n    overLimit: pending_approval"));
    expect((await refund("charge=ch_1&amount=10")).status).toBe(200);
    const held = JSON.parse((await refund("charge=ch_1&amount=900")).body) as { decisionId: string };
    await deny(held.decisionId, { ledgerPath: config.ledgerPath });

    expect(JSON.parse((await refund("charge=ch_1&amount=10")).body).status).toBe("pending_approval");
    expect((await refund("charge=ch_2&amount=10")).status).toBe(200);
    expect(received).toHaveLength(2);
  });

  it("stays refused after a human says no", async () => {
    await policy(HOLD);
    const { decisionId } = JSON.parse((await ask("/stripe/v1")).body) as { decisionId: string };
    await deny(decisionId, { ledgerPath: config.ledgerPath });
    expect(JSON.parse((await ask("/stripe/v1")).body)).toMatchObject({ status: "denied" });
  });
});

describe("limits and failures", () => {
  const LIMIT = 1024 * 1024;

  it("accepts a body of exactly 1 MiB and refuses one byte more", async () => {
    await policy(ALLOW_ALL);
    expect((await refund("a".repeat(LIMIT))).status).toBe(200);
    expect((await refund("a".repeat(LIMIT + 1))).status).toBe(413);
    // Without a Content-Length, only counting can tell.
    expect(
      (await refund("a".repeat(LIMIT * 3), { "transfer-encoding": "chunked" })).status,
    ).toBe(413);
    expect(received).toHaveLength(1);
    expect(await ledger()).toHaveLength(1);
  });

  it("answers 502 when the API cannot be reached, without a header value", async () => {
    await policy(ALLOW_ALL);
    const closed = http.createServer();
    const freePort = await listen(closed);
    await new Promise((resolve) => closed.close(resolve));
    await start(`http://127.0.0.1:${freePort}`);

    const reply = await call("/stripe/v1");
    expect(reply.status).toBe(502);
    expect(reply.body).toContain("ECONNREFUSED");
    expect(JSON.stringify(reply)).not.toContain(KEY);
  });

  it("survives an API that hangs up, before or during its answer", async () => {
    await policy(ALLOW_ALL);
    answer = (req) => req.socket.destroy();
    expect((await call("/stripe/v1")).status).toBe(502);

    answer = (req, res) => {
      res.writeHead(200, { "content-length": "100" });
      res.write("half", () => req.socket.destroy());
    };
    // Cut short for the agent too, rather than passed off as a whole answer.
    await expect(call("/stripe/v1")).rejects.toThrow();

    answer = (_req, res) => res.end("ok");
    expect((await call("/stripe/v1")).status).toBe(200);
  });

  it("survives an API that answers early and hangs up during the upload", async () => {
    await policy(ALLOW_ALL);
    const hasty = net.createServer((socket) => {
      socket.on("error", () => undefined);
      socket.once("data", () => {
        socket.write("HTTP/1.1 413 Too Large\r\ncontent-length: 0\r\n\r\n", () =>
          socket.resetAndDestroy(),
        );
      });
    });
    await new Promise<void>((resolve) => hasty.listen(0, "127.0.0.1", resolve));
    await start(`http://127.0.0.1:${(hasty.address() as AddressInfo).port}`);

    for (let i = 0; i < 5; i += 1) {
      const reply = await refund("a".repeat(LIMIT)).catch(() => undefined);
      expect([413, 502, undefined]).toContain(reply?.status);
    }
    hasty.close();
    expect((await call("/nope")).status).toBe(404);
  });

  it("records nothing when the agent leaves before its body is complete", async () => {
    await policy(ALLOW_ALL);
    await new Promise<void>((resolve) => {
      const socket = net.connect(port, "127.0.0.1", () => {
        socket.write(
          `POST /stripe/v1 HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\n` +
            `Content-Length: 100\r\n\r\npartial`,
          () => setTimeout(() => socket.destroy(), 100),
        );
      });
      socket.on("close", () => resolve());
    });
    expect((await call("/nope")).status).toBe(404);
    expect(received).toHaveLength(0);
    expect(await ledger()).toHaveLength(0);
  });

  it("never puts the key in any of its own answers", async () => {
    await policy(`rules:\n  - resource: "GET *"\n    verdict: denied\n`);
    const replies = [
      await call("/stripe/v1"),
      await call("/stripe/v1", { method: "POST" }),
      await call("/nope"),
      await call("/stripe//v1"),
      await call("/stripe/v1", { method: "TRACE" }),
    ];
    expect(replies.map(({ status }) => status)).toEqual([403, 403, 404, 400, 405]);
    expect(JSON.stringify(replies)).not.toContain(KEY);
  });
});

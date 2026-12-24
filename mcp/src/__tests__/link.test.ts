import { describe, expect, it } from "vitest";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { createUpstreamLink, type LinkEffects } from "../link.js";
import type { UpstreamConnection } from "../upstream.js";

const MINUTE = 60_000;

/** A bank server that can be made to fail, crash, and count its starts. */
function fakeBank(options: { readonly expiresInSeconds?: number } = {}) {
  const state = { now: 0, starts: 0, failing: false, warnings: [] as string[] };
  const clients: { closed: boolean; onclose?: () => void }[] = [];
  const effects: LinkEffects = {
    prepare: async (config) => ({
      config,
      ...(options.expiresInSeconds !== undefined ? { expiresInSeconds: options.expiresInSeconds } : {}),
    }),
    connect: async () => {
      if (state.failing) throw new Error("spawn failed");
      state.starts += 1;
      const start = state.starts;
      const client = {
        closed: false,
        close: async () => {
          client.closed = true;
          (client as { onclose?: () => void }).onclose?.();
        },
        callTool: async () => ({ content: [{ type: "text", text: `start ${start}` }] }),
      };
      clients.push(client);
      return { name: "bank", client: client as unknown as Client, tools: [] } satisfies UpstreamConnection;
    },
    warn: (message) => void state.warnings.push(message),
    now: () => state.now,
  };
  const link = createUpstreamLink({ name: "bank", command: "bank-mcp" }, effects);
  const call = () =>
    link.with(async (bank) => {
      const { content } = await bank.call("pay", {});
      return (content[0] as { text: string }).text;
    });
  return { state, clients, link, call };
}

describe("a link to an upstream server", () => {
  it("starts the server once, however many calls use it", async () => {
    const { state, call } = fakeBank();
    expect(await Promise.all([call(), call(), call()])).toEqual(["start 1", "start 1", "start 1"]);
    expect(state.starts).toBe(1);
  });

  it("starts it again after it crashed", async () => {
    const { clients, call } = fakeBank();
    await call();
    clients[0]?.onclose?.();
    expect(await call()).toBe("start 2");
  });

  it("does not run the call when the server cannot start, and waits before trying again", async () => {
    const { state, call } = fakeBank();
    state.failing = true;
    expect(await call()).toBeUndefined();

    state.failing = false;
    expect(await call()).toBeUndefined();
    expect(state.warnings).toHaveLength(1);

    state.now += MINUTE;
    expect(await call()).toBe("start 1");
  });

  it("renews credentials before they expire", async () => {
    const { state, clients, call } = fakeBank({ expiresInSeconds: 9 * 3600 });
    await call();
    state.now = 8 * 60 * MINUTE;
    expect(await call()).toBe("start 1");
    state.now = 8.5 * 60 * MINUTE;
    expect(await call()).toBe("start 2");
    expect(clients.map((client) => client.closed)).toEqual([true, false]);
  });

  it("keeps the old session when renewing fails", async () => {
    const { state, call } = fakeBank({ expiresInSeconds: 3600 });
    await call();
    state.now = 59 * MINUTE;
    state.failing = true;
    expect(await call()).toBe("start 1");
  });

  /** Closing it would cut a payment off with no way to tell whether it went through. */
  it("lets a running call finish on the session it started on", async () => {
    const { state, clients, link, call } = fakeBank({ expiresInSeconds: 3600 });
    let finish = (): void => undefined;
    const running = link.with(async () => {
      await new Promise<void>((resolve) => (finish = resolve));
      return "paid";
    });
    await call();

    state.now = 59 * MINUTE;
    expect(await call()).toBe("start 2");
    expect(clients[0]?.closed).toBe(false);

    finish();
    expect(await running).toBe("paid");
    expect(clients[0]?.closed).toBe(true);
  });
});

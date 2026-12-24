import { describe, it, expect } from "vitest";
import { dashboardIdentity, localVia } from "../via.js";

describe("dashboardIdentity", () => {
  it("uses the configured name", () => {
    expect(dashboardIdentity("marie")).toBe("dashboard:marie");
  });

  it("falls back to the OS user, never to plain dashboard", () => {
    expect(dashboardIdentity(undefined, { username: "issa", hostname: "desk" })).toBe(
      "dashboard:issa@desk",
    );
    expect(dashboardIdentity("  ", { username: "issa", hostname: "desk" })).toBe(
      "dashboard:issa@desk",
    );
  });

  it("keeps the value on one line", () => {
    expect(dashboardIdentity("a\nb")).toBe("dashboard:a b");
  });
});

describe("localVia", () => {
  it("names the surface, the OS user and the machine", () => {
    expect(localVia("cli", { username: "issa", hostname: "desk" })).toBe("cli:issa@desk");
    expect(localVia("tui", { username: "issa", hostname: "desk" })).toBe("tui:issa@desk");
  });

  it("falls back to the real identity", () => {
    expect(localVia("cli")).toMatch(/^cli:.+@.+$/);
  });

  it("survives an OS that cannot name the user", () => {
    expect(localVia("cli", { username: "", hostname: "" })).toBe("cli:unknown@unknown");
  });

  it("keeps the value on one line", () => {
    expect(localVia("cli", { username: "a\nb", hostname: "h" })).toBe("cli:a b@h");
  });
});

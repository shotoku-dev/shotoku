import { describe, it, expect } from "vitest";
import { localVia } from "../via.js";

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

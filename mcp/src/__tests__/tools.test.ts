import { describe, it, expect } from "vitest";
import { exposedShotokuTools, isHiddenShotokuTool, type ToolExposure } from "../tools.js";

const names = (exposure: ToolExposure) => exposedShotokuTools(exposure).map((t) => t.name);

describe("exposedShotokuTools", () => {
  it("lists nothing of Shotoku's own when tools are wrapped", () => {
    expect(names({ wrapping: true, showShotokuTools: false, allowApprovals: false })).toEqual([]);
  });

  it("keeps approval tools hidden while wrapping, even with ALLOW_APPROVALS", () => {
    expect(names({ wrapping: true, showShotokuTools: false, allowApprovals: true })).toEqual([]);
  });

  it("lists them again with SHOTOKU_MCP_SHOW_SHOTOKU_TOOLS", () => {
    expect(names({ wrapping: true, showShotokuTools: true, allowApprovals: false })).toEqual([
      "authorize_action",
      "get_decision",
      "get_pending_approvals",
    ]);
  });

  it("still needs ALLOW_APPROVALS for the approval tools", () => {
    expect(names({ wrapping: true, showShotokuTools: true, allowApprovals: true })).toContain(
      "approve_decision",
    );
  });

  it("is unchanged in advisory mode, without upstreams", () => {
    expect(names({ wrapping: false, showShotokuTools: false, allowApprovals: false })).toEqual([
      "authorize_action",
      "get_decision",
      "get_pending_approvals",
    ]);
  });
});

describe("isHiddenShotokuTool", () => {
  const wrapping: ToolExposure = { wrapping: true, showShotokuTools: false, allowApprovals: false };

  it("flags a Shotoku tool that is not listed", () => {
    expect(isHiddenShotokuTool("authorize_action", wrapping)).toBe(true);
    expect(isHiddenShotokuTool("get_pending_approvals", wrapping)).toBe(true);
  });

  it("leaves wrapped and unknown names alone", () => {
    expect(isHiddenShotokuTool("demo__pay_invoice", wrapping)).toBe(false);
    expect(isHiddenShotokuTool("something_else", wrapping)).toBe(false);
  });

  it("flags nothing when Shotoku's tools are listed", () => {
    expect(isHiddenShotokuTool("authorize_action", { ...wrapping, showShotokuTools: true })).toBe(
      false,
    );
  });
});

describe("authorize_action's description", () => {
  it("sends agents to the gated tools instead of asking first", () => {
    const [tool] = exposedShotokuTools({
      wrapping: false,
      showShotokuTools: false,
      allowApprovals: false,
    });
    expect(tool?.description).toContain("Gated tools are already checked on every call");
    expect(tool?.description).toContain("call them directly, never this first");
    expect(JSON.stringify(tool?.inputSchema)).not.toContain("USD");
  });
});

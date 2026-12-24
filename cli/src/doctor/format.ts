import { verdictOf, type DoctorReport, type Reach, type Verdict } from "./check.js";

const SYMBOL: Readonly<Record<Reach, string>> = {
  reachable: "✗",
  out_of_reach: "✓",
  unknown: "◷",
};

const HEADLINE: Readonly<Record<Verdict, string>> = {
  not_enforced: "✗ NOT ENFORCED",
  incomplete: "◷ INCOMPLETE",
  out_of_reach: "✓ OUT OF REACH",
};

const NEXT: Readonly<Record<Verdict, readonly string[]>> = {
  not_enforced: [
    "→ Run Shotoku as another user, which keeps these files to itself:",
    "  https://github.com/shotoku-dev/shotoku/blob/main/docs/guides/serve.md",
    "→ Or give this agent no terminal and no file tools.",
    "→ Then run shotoku doctor again, from the agent's own terminal.",
  ],
  incomplete: [
    "→ Point it at the files Shotoku uses:",
    "  shotoku doctor --policy <path> --ledger <path> --upstreams <path>",
  ],
  out_of_reach: ["→ This holds for the user above. Run it from every terminal an agent has."],
};

export function formatDoctor(report: DoctorReport): string {
  const verdict = verdictOf(report);
  const lines = [`${HEADLINE[verdict]}  for an agent with a terminal running as ${report.user}`, ""];

  for (const { subject, reach, path, notes } of report.findings) {
    lines.push(`  ${SYMBOL[reach]} ${subject}${path === undefined ? "" : `  ${path}`}`);
    for (const note of notes) lines.push(`      ${note}`);
  }

  lines.push(
    "",
    "  Not checked: other copies of a key (a .env file, a logged-in browser), servers",
    "  the agent still connects to directly, admin rights, and anything that needs no key.",
    "",
    ...NEXT[verdict].map((line) => `  ${line}`),
  );
  return lines.join("\n");
}

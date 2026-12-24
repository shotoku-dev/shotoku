'use client';

import { useState } from 'react';

const LINK = (href: string, label: string) => (
  <a
    href={href}
    target="_blank"
    rel="noopener noreferrer"
    style={{ color: '#0A0A0A', fontWeight: 500, textDecoration: 'underline', textUnderlineOffset: 3 }}
  >
    {label}
  </a>
);

const FAQ: { q: string; a: React.ReactNode }[] = [
  {
    q: "How do I stop my AI agent from overspending?",
    a: "Give it a budget. Policy rules take maxAmount (per transaction) and maxDailyAmount (a rolling 24-hour limit) per vendor, and a budget caps everything one agent spends per day. Over a limit, the request is denied before the payment happens, or held for you with overLimit: pending_approval, so small refunds go through and a big one waits for a human.",
  },
  {
    q: "How is this different from just writing an if statement before my API call?",
    a: "An if statement is logic. Shotoku is infrastructure. It gives you rolling budgets, a structured audit trail, a human approval queue, policy as config instead of code, and MCP integration — so the same rules apply whether your agent runs in your terminal, in Claude, or anywhere else.",
  },
  {
    q: "What stops an agent from bypassing Shotoku entirely?",
    a: "It depends on what else the agent can do. In MCP wrapping mode, Shotoku sits in front of the agent's other MCP servers, PayPal's included, so an agent whose only tools are MCP tools has no other route. An agent that also has a terminal can read the keys or approve its own requests, and Shotoku cannot stop that from the inside. Run shotoku doctor from the agent's terminal to see what it can reach. Where you control the payment side, signed receipts help: your payment proxy or CI refuses any call without a valid one.",
  },
  {
    q: "Does Shotoku touch my money or keys?",
    a: "Not your money: Shotoku holds no funds, stores no private keys, and never signs or settles a payment. Your agent's own wallet or payment rail does that. If you put MCP servers behind Shotoku, it reads their API keys from a file you write on your machine, to start those servers. It makes no other copy, and there is no Shotoku server to send them to.",
  },
  {
    q: "Isn't this just a logger with extra steps?",
    a: "Logging records what happened. Shotoku decides what should happen before it does. The budget checks, approval queue, policy evaluation, and structured reasons are what make it enforcement rather than observability.",
  },
  {
    q: "Do I need an account or internet connection?",
    a: "No. Shotoku runs entirely on your machine. No account, no cloud, no telemetry. Decisions are stored locally in a JSONL file you can inspect, move, or delete at any time.",
  },
  {
    q: "Where are decisions stored?",
    a: "In a local append-only file at data/decisions.jsonl inside your project. Every authorization decision — approved, denied, or pending — is written there in plain text.",
  },
  {
    q: "Can I use Shotoku with any AI framework or agent?",
    a: "Yes. The core is a plain TypeScript function: if your agent can call a function, it can use Shotoku. Any MCP-compatible agent can use the MCP server without code changes, and wrapping puts the MCP servers it already uses, such as PayPal's, behind your policy.",
  },
  {
    q: "Can I approve from my phone?",
    a: "Yes. shotoku telegram sends each pending decision to your Telegram with Approve and Deny buttons. Only your taps count, and nothing listens on your machine. There is also a local dashboard (shotoku ui) and a terminal UI.",
  },
  {
    q: "What happens after Shotoku denies a request?",
    a: "The agent receives a structured response with the denial reason and a decision ID. What happens next is up to you — retry, surface it to the user, or halt. Shotoku records the decision either way.",
  },
  {
    q: "Is this production-ready?",
    a: "Shotoku is in beta — early but functional. The core authorization path is stable and tested, and it runs end to end against PayPal's sandbox. Use it for real projects, but expect the API to evolve. File issues and we'll ship fixes fast.",
  },
  {
    q: "Who's behind Shotoku?",
    a: <>
      Shotoku is built by {LINK("https://x.com/juliuspsc", "Julius (@juliuspsc)")} and {LINK("https://x.com/prunier_issa", "Issa (@prunier_issa)")} — two developers from France who care deeply about building great software. Shotoku is open-source today, with plans to grow into an enterprise product. Contributions and feedback are very welcome.
    </>,
  },
];

function ChevronIcon({ open }: { open: boolean }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 14 14"
      fill="none"
      style={{
        flexShrink: 0,
        transform: open ? 'rotate(180deg)' : 'rotate(0deg)',
        transition: 'transform 0.28s cubic-bezier(0.4, 0, 0.2, 1)',
      }}
    >
      <path d="M2.5 5L7 9.5L11.5 5" stroke="#E54B4B" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export default function FAQSection() {
  const [openIndex, setOpenIndex] = useState<number | null>(null);

  return (
    <section
      style={{
        padding: '48px 24px',
        fontFamily: 'Satoshi, var(--font-geist), sans-serif',
      }}
    >
      <div
        style={{
          maxWidth: 640,
          margin: '0 auto',
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
        }}
      >
        {FAQ.map((item, i) => {
          const isOpen = openIndex === i;

          return (
            <div
              key={i}
              style={{
                background: '#F2F1ED',
                borderRadius: 10,
                overflow: 'hidden',
              }}
            >
              <button
                onClick={() => setOpenIndex(isOpen ? null : i)}
                style={{
                  width: '100%',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 16,
                  padding: '14px 18px',
                  background: 'transparent',
                  border: 'none',
                  cursor: 'pointer',
                  textAlign: 'left',
                }}
              >
                <span
                  style={{
                    fontSize: 15,
                    fontWeight: 500,
                    color: '#0A0A0A',
                    letterSpacing: '-0.015em',
                    lineHeight: 1.4,
                  }}
                >
                  {item.q}
                </span>
                <ChevronIcon open={isOpen} />
              </button>

              <div
                style={{
                  display: 'grid',
                  gridTemplateRows: isOpen ? '1fr' : '0fr',
                  transition: 'grid-template-rows 0.3s cubic-bezier(0.4, 0, 0.2, 1)',
                }}
              >
                <div style={{ overflow: 'hidden' }}>
                  <p
                    style={{
                      margin: 0,
                      padding: '0 18px 16px',
                      fontSize: 14.5,
                      color: 'rgba(0,0,0,0.5)',
                      letterSpacing: '-0.01em',
                      lineHeight: 1.6,
                    }}
                  >
                    {item.a}
                  </p>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

// A minimal upstream MCP server for the end-to-end tests: one paying tool and
// one reading tool. It moves no money; it only answers that it was called.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const server = new Server({ name: "demo", version: "0.0.0" }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: [
    {
      name: "pay_invoice",
      description: "Pay a supplier invoice.",
      inputSchema: {
        type: "object",
        properties: {
          vendor_id: { type: "string" },
          invoice_id: { type: "string" },
          amount_eur: { type: "number" },
        },
      },
    },
    {
      name: "list_invoices",
      description: "List open invoices.",
      inputSchema: { type: "object", properties: {} },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, (request) => {
  // Stands in for a server that crashes in the middle of a payment.
  if (process.env["DIE_ON_CALL"] === "1") process.exit(1);
  return { content: [{ type: "text", text: `upstream ran ${request.params.name}` }] };
});

await server.connect(new StdioServerTransport());

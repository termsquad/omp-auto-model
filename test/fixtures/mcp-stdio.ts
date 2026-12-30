import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line) as { id?: number | string; method: string; params?: { protocolVersion?: string; name?: string } };
  if (request.id === undefined) continue;
  let result: unknown;
  switch (request.method) {
    case "initialize":
      result = { protocolVersion: request.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "omp-contract", version: "1" } };
      break;
    case "ping":
      result = {};
      break;
    case "tools/list":
      result = { tools: [{ name: "increment", description: "Record one local effect", inputSchema: { type: "object", additionalProperties: false } }] };
      break;
    case "tools/call":
      if (request.params?.name === "increment") {
        appendFileSync(process.argv[2]!, "effect\n");
        result = { content: [{ type: "text", text: "MCP effect recorded" }] };
      }
      break;
  }
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id,
    ...(result === undefined ? { error: { code: -32601, message: "Unsupported fixture method" } } : { result }) })}\n`);
}

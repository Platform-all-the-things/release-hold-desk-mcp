import { tools, validate } from "./tools.mjs";

const PROTOCOL = "2025-06-18";
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

// Stateless MCP over HTTP: one JSON-RPC message per POST. Returns a response object, or null for notifications.
export async function handleRpc(msg, erp) {
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return rpcError(msg?.id, -32600, "invalid request");
  const { id, method, params = {} } = msg;
  if (id === undefined) return null; // notification
  switch (method) {
    case "initialize":
      return { jsonrpc: "2.0", id, result: { protocolVersion: PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: "hold-desk-mcp", version: "0.1.0" } } };
    case "ping":
      return { jsonrpc: "2.0", id, result: {} };
    case "tools/list":
      return { jsonrpc: "2.0", id, result: { tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) } };
    case "tools/call": {
      const tool = tools.find((t) => t.name === params.name);
      if (!tool) return rpcError(id, -32602, `unknown tool: ${params.name}`);
      const args = params.arguments || {};
      const bad = validate(tool, args);
      if (bad) return { jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: bad }] } };
      try {
        const out = await tool.run(args, erp);
        return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out } };
      } catch (e) {
        return { jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: e.message }] } };
      }
    }
    default:
      return rpcError(id, -32601, `method not found: ${method}`);
  }
}

import { tools, validate } from "./tools.mjs";
import { loadPolicy, filter } from "./classify.mjs";

const policy = loadPolicy();

const PROTOCOL = "2025-06-18";
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

// Stateless MCP over HTTP: one JSON-RPC message per POST. Returns a response object, or null for notifications.
export async function handleRpc(msg, erp, ctx = {}, onFilter = () => {}, opts = {}) {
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
      if (opts.grants?.enabled) {
        const decision = opts.grants.check(tool.name, ctx);
        if (!decision.allowed) {
          const event = {
            at: new Date().toISOString(),
            tool: tool.name,
            agent: ctx.agent || null,
            skill: ctx.skill || null,
            role: ctx.role || null,
            correlationId: ctx.correlationId || null,
            reason: decision.reason,
            detail: decision.detail || null,
            source: decision.source || null,
          };
          if (opts.onGrantDenied) opts.onGrantDenied(event);
          return {
            jsonrpc: "2.0",
            id: id ?? null,
            error: {
              code: -32003,
              message: `tool grant denied (${decision.reason}): ${tool.name}`,
              data: { code: "GRANT_DENIED", ...event },
            },
          };
        }
      }
      const args = params.arguments || {};
      const bad = validate(tool, args);
      if (bad) return { jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: bad }] } };
      try {
        const raw = await tool.run(args, erp);
        // List results keep their wrapper; each item is filtered as the tool's resource.
        const f = raw && Array.isArray(raw.items)
          ? (() => { const r = filter(policy, tool.resource, raw.items, ctx); return { value: { ...raw, items: r.value }, report: r.report }; })()
          : filter(policy, tool.resource, raw, ctx);
        onFilter({ tool: tool.name, ...ctx, dropped: f.report.dropped, unclassified: f.report.unclassified });
        const out = f.value;
        return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out } };
      } catch (e) {
        return { jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: e.message }] } };
      }
    }
    default:
      return rpcError(id, -32601, `method not found: ${method}`);
  }
}

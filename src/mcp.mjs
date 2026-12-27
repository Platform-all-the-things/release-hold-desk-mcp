import { tools, validate } from "./tools.mjs";
import { loadPolicy, filter, clearance } from "./classify.mjs";

const policy = loadPolicy();

const PROTOCOL = "2025-06-18";
const WRITE_TOOLS = new Set(["add_hold_note"]);
const UNTRUSTED_KEYS = new Set(["notes", "note", "reason", "text", "name", "paymentTerms", "releaseReason"]);
const CONTROL_RE = /[\u0000-\u0008\u000B-\u001F\u007F\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;
const rpcError = (id, code, message, data) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data ? { data } : {}) } });

function sanitizeUntrusted(node, keyName = "", inUntrusted = false) {
  if (typeof node === "string") {
    if (inUntrusted || UNTRUSTED_KEYS.has(keyName)) {
      const cleaned = node.normalize("NFKC").replace(CONTROL_RE, "").replace(/<\s*\/?\s*untrusted_data\b[^>]*>/gi, (m) => m.replace(/</g, "&lt;").replace(/>/g, "&gt;"));
      return `<untrusted_data>${cleaned}</untrusted_data>`;
    }
    return node;
  }
  if (Array.isArray(node)) return node.map((x) => sanitizeUntrusted(x, keyName, inUntrusted || UNTRUSTED_KEYS.has(keyName)));
  if (node && typeof node === "object") {
    const out = {};
    for (const [k, v] of Object.entries(node)) out[k] = sanitizeUntrusted(v, k, inUntrusted || UNTRUSTED_KEYS.has(keyName));
    return out;
  }
  return node;
}

// Stateless MCP over HTTP: one JSON-RPC message per POST. Returns a response object, or null for notifications.
export async function handleRpc(msg, erp, ctx = {}, onFilter = () => {}, opts = {}) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return rpcError(msg?.id, -32600, "invalid request");
  const { id, method } = msg;
  const params = msg.params === undefined ? {} : msg.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) return rpcError(id, -32602, "invalid params");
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
      if (!tool) return rpcError(id, -32602, "unknown tool");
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
          return rpcError(id, -32003, `tool grant denied (${decision.reason})`, {
            code: "GRANT_DENIED",
            reason: event.reason,
            correlationId: event.correlationId,
          });
        }
      }
      if (WRITE_TOOLS.has(tool.name) && clearance(policy, ctx) < 0) {
        return rpcError(id, -32003, "tool write denied", { code: "CLEARANCE_DENIED", correlationId: ctx.correlationId || null });
      }
      const args = params.arguments === undefined ? {} : params.arguments;
      if (!args || typeof args !== "object" || Array.isArray(args)) {
        return { jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: "arguments must be an object" }] } };
      }
      const bad = validate(tool, args);
      if (bad) return { jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: bad }] } };
      try {
        const raw = await tool.run(args, erp, ctx);
        // List results keep their wrapper; each item is filtered as the tool's resource.
        const f = raw && Array.isArray(raw.items)
          ? (() => { const r = filter(policy, tool.resource, raw.items, ctx); return { value: { ...raw, items: r.value }, report: r.report }; })()
          : filter(policy, tool.resource, raw, ctx);
        onFilter({ tool: tool.name, ...ctx, dropped: f.report.dropped, unclassified: f.report.unclassified });
        const out = sanitizeUntrusted(f.value);
        return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out } };
      } catch (e) {
        return { jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: e.message }] } };
      }
    }
    default:
      return rpcError(id, -32601, "method not found");
  }
}

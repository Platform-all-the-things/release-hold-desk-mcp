import http from "node:http";
import { handleRpc } from "./mcp.mjs";
import { erpClient } from "./erp.mjs";
import { createTelemetry, parseTraceparent, KIND } from "./telemetry.mjs";
import { createGrantEnforcer } from "./grants.mjs";

const ALLOWED_METHODS = new Set(["initialize", "ping", "tools/list", "tools/call"]);
const ALLOWED_TOOLS = new Set(["list_open_holds", "get_hold", "get_customer_credit", "list_customer_invoices", "get_order", "add_hold_note"]);
const clip = (v) => (typeof v === "string" ? v.replace(/[\r\n\x00-\x1f]/g, "").slice(0, 128) : undefined);

export function createServer(erp, telemetry = createTelemetry({ env: {} }), grants = null) {
  return http.createServer(async (req, res) => {
    const send = (code, body) => {
      const t = JSON.stringify(body);
      res.writeHead(code, {
        "content-type": "application/json",
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
      });
      res.end(t);
    };
    try {
      if (req.method === "GET" && req.url === "/healthz") return send(200, { status: "ok" });
      if (req.method === "POST" && req.url === "/mcp") {
        let raw = ""; let size = 0;
        for await (const c of req) { size += c.length; if (size > 64 * 1024) return send(413, { error: "too large" }); raw += c; }
        let msg;
        try { msg = JSON.parse(raw); } catch { return send(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); }
        if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
          return send(400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } });
        }
        const safeMethod = typeof msg.method === "string" && ALLOWED_METHODS.has(msg.method) ? msg.method : "unknown";
        const rawTool = msg.method === "tools/call" && msg.params && typeof msg.params === "object" ? msg.params.name : undefined;
        const safeTool = typeof rawTool === "string" && ALLOWED_TOOLS.has(rawTool) ? rawTool : (rawTool !== undefined ? "unknown" : undefined);
        const out = await telemetry.withSpan(safeTool ? `mcp tools/call ${safeTool}` : `mcp ${safeMethod}`, {
          kind: KIND.SERVER,
          parent: parseTraceparent(req.headers.traceparent),
          attributes: { "mcp.method.name": safeMethod, "gen_ai.tool.name": safeTool },
        }, async (span) => {
          const ctx = {
            role: clip(req.headers["x-user-role"]),
            agent: clip(req.headers["x-agent-name"]),
            skill: clip(req.headers["x-skill-name"]),
            correlationId: clip(req.headers["x-correlation-id"]),
          };
          const r = await handleRpc(msg, erp, ctx, (e) => {
            if (e.dropped.length || e.unclassified.length) console.log(JSON.stringify({ msg: "mcp field filter", tool: e.tool, role: e.role || null, agent: e.agent || null, dropped: [...new Set(e.dropped)], unclassified: [...new Set(e.unclassified)] }));
          }, {
            grants,
            onGrantDenied: (e) => {
              span.setAttribute("policy.decision", "deny");
              span.setAttribute("policy.deny_reason", e.reason);
              if (e.agent) span.setAttribute("gen_ai.agent.name", e.agent);
              if (e.correlationId) span.setAttribute("org.correlation_id", e.correlationId);
              console.log(JSON.stringify({
                msg: "mcp tool grant denied",
                at: e.at,
                correlation_id: e.correlationId,
                tool: e.tool,
                agent: e.agent,
                skill: e.skill,
                role: e.role,
                reason: e.reason,
                detail: e.detail,
                policy_source: e.source,
              }));
            },
          });
          if (r?.error || r?.result?.isError) span.setError(r.error?.message || r.result.content?.[0]?.text || "tool error");
          return r;
        });
        if (out === null) { res.writeHead(202); return res.end(); }
        return send(200, out);
      }
      return send(404, { error: "not found" });
    } catch {
      return send(500, { jsonrpc: "2.0", id: null, error: { code: -32603, message: "internal error" } });
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const telemetry = createTelemetry();
  const erp = erpClient(process.env.ERP_URL || "http://erp-mock:8080", fetch, telemetry.traceHeaders);
  const grants = createGrantEnforcer({
    registryDir: process.env.GRANT_REGISTRY_DIR,
    grantsFile: process.env.GRANTS_FILE,
    allowDisabled: process.env.GRANTS_ALLOW_DISABLED === "true",
  });
  const port = Number(process.env.PORT || 8080);
  const server = createServer(erp, telemetry, grants);
  server.listen(port, "0.0.0.0", () => console.log(JSON.stringify({ msg: "hold-desk-mcp listening", port, grants_enabled: grants.enabled })));
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => server.close(async () => { await telemetry.flush(); process.exit(0); }));
}

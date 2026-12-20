import http from "node:http";
import { handleRpc } from "./mcp.mjs";
import { erpClient } from "./erp.mjs";
import { createTelemetry, parseTraceparent, KIND } from "./telemetry.mjs";

export function createServer(erp, telemetry = createTelemetry({ env: {} })) {
  return http.createServer(async (req, res) => {
    const send = (code, body) => { const t = JSON.stringify(body); res.writeHead(code, { "content-type": "application/json" }); res.end(t); };
    if (req.method === "GET" && req.url === "/healthz") return send(200, { status: "ok" });
    if (req.method === "POST" && req.url === "/mcp") {
      let raw = ""; let size = 0;
      for await (const c of req) { size += c.length; if (size > 64 * 1024) return send(413, { error: "too large" }); raw += c; }
      let msg;
      try { msg = JSON.parse(raw); } catch { return send(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); }
      const tool = msg.method === "tools/call" ? msg.params?.name : undefined;
      const out = await telemetry.withSpan(tool ? `mcp tools/call ${tool}` : `mcp ${msg.method}`, {
        kind: KIND.SERVER,
        parent: parseTraceparent(req.headers.traceparent),
        attributes: { "mcp.method.name": msg.method, "gen_ai.tool.name": tool },
      }, async (span) => {
        const ctx = { role: req.headers["x-user-role"], agent: req.headers["x-agent-name"] };
        const r = await handleRpc(msg, erp, ctx, (e) => {
          if (e.dropped.length || e.unclassified.length) console.log(JSON.stringify({ msg: "mcp field filter", tool: e.tool, role: e.role || null, agent: e.agent || null, dropped: [...new Set(e.dropped)], unclassified: [...new Set(e.unclassified)] }));
        });
        if (r?.error || r?.result?.isError) span.setError(r.error?.message || r.result.content?.[0]?.text || "tool error");
        return r;
      });
      if (out === null) { res.writeHead(202); return res.end(); }
      return send(200, out);
    }
    return send(404, { error: "not found" });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const telemetry = createTelemetry();
  const erp = erpClient(process.env.ERP_URL || "http://erp-mock:8080", fetch, telemetry.traceHeaders);
  const port = Number(process.env.PORT || 8080);
  const server = createServer(erp, telemetry);
  server.listen(port, "0.0.0.0", () => console.log(JSON.stringify({ msg: "hold-desk-mcp listening", port })));
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => server.close(async () => { await telemetry.flush(); process.exit(0); }));
}

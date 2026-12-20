import http from "node:http";
import { handleRpc } from "./mcp.mjs";
import { erpClient } from "./erp.mjs";

export function createServer(erp) {
  return http.createServer(async (req, res) => {
    const send = (code, body) => { const t = JSON.stringify(body); res.writeHead(code, { "content-type": "application/json" }); res.end(t); };
    if (req.method === "GET" && req.url === "/healthz") return send(200, { status: "ok" });
    if (req.method === "POST" && req.url === "/mcp") {
      let raw = ""; let size = 0;
      for await (const c of req) { size += c.length; if (size > 64 * 1024) return send(413, { error: "too large" }); raw += c; }
      let msg;
      try { msg = JSON.parse(raw); } catch { return send(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); }
      const out = await handleRpc(msg, erp);
      if (out === null) { res.writeHead(202); return res.end(); }
      return send(200, out);
    }
    return send(404, { error: "not found" });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const erp = erpClient(process.env.ERP_URL || "http://erp-mock:8080");
  const port = Number(process.env.PORT || 8080);
  const server = createServer(erp);
  server.listen(port, "0.0.0.0", () => console.log(JSON.stringify({ msg: "hold-desk-mcp listening", port })));
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => server.close(() => process.exit(0)));
}

import test from "node:test";
import assert from "node:assert/strict";
import { handleRpc } from "../src/mcp.mjs";
import { tools } from "../src/tools.mjs";
import { createServer } from "../src/server.mjs";
import { createTelemetry } from "../src/telemetry.mjs";
import { erpClient } from "../src/erp.mjs";

const calls = [];
const erp = { get: async (p) => { calls.push(["GET", p]); return { ok: p }; }, post: async (p, b) => { calls.push(["POST", p, b]); return { ok: true }; } };
const rpc = (method, params, id = 1) => handleRpc({ jsonrpc: "2.0", id, method, params }, erp);

test("initialize and list tools", async () => {
  assert.equal((await rpc("initialize", {})).result.serverInfo.name, "hold-desk-mcp");
  const names = (await rpc("tools/list")).result.tools.map((t) => t.name);
  assert.deepEqual(names.sort(), ["add_hold_note", "get_customer_credit", "get_hold", "get_order", "list_customer_invoices", "list_open_holds"]);
});
test("no tool can release a hold", () => {
  assert.ok(!tools.some((t) => /release/i.test(t.name)));
  assert.ok(!tools.some((t) => t.run.toString().includes("/release")));
});
test("call maps to ERP path", async () => {
  const r = await rpc("tools/call", { name: "get_customer_credit", arguments: { customerId: "C-1002" } });
  assert.equal(r.result.isError, undefined);
  assert.deepEqual(calls.at(-1), ["GET", "/v1/customers/C-1002"]);
});
test("rejects path-injection ids and unknown args", async () => {
  assert.equal((await rpc("tools/call", { name: "get_hold", arguments: { holdId: "../admin/reset" } })).result.isError, true);
  assert.equal((await rpc("tools/call", { name: "get_hold", arguments: { holdId: "H-1", extra: "x" } })).result.isError, true);
});
test("add_hold_note requires clearance and posts as the caller agent", async () => {
  const denied = await handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "add_hold_note", arguments: { holdId: "H-2001", text: "recommend release" } } }, erp, {});
  assert.equal(denied.error.code, -32003);
  await handleRpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "add_hold_note", arguments: { holdId: "H-2001", text: "recommend release" } } }, erp, { role: "approver", agent: "hold-desk-agent" });
  assert.deepEqual(calls.at(-1), ["POST", "/v1/holds/H-2001/notes", { author: "hold-desk-agent", text: "recommend release" }]);
});
test("notifications get no response; unknown methods error", async () => {
  assert.equal(await handleRpc({ jsonrpc: "2.0", method: "notifications/initialized" }, erp), null);
  assert.equal((await rpc("nope")).error.code, -32601);
});
test("list_open_holds accepts the pricing stage and rejects unknown stages", async () => {
  await rpc("tools/call", { name: "list_open_holds", arguments: { stage: "pricing" } });
  assert.deepEqual(calls.at(-1), ["GET", "/v1/holds?status=open&stage=pricing"]);
  assert.equal((await rpc("tools/call", { name: "list_open_holds", arguments: { stage: "x" } })).result.isError, true);
});
test("tools/call emits a server span with mcp.method.name and gen_ai.tool.name, and the ERP call carries traceparent", async () => {
  const posts = []; const erpHeaders = [];
  const telemetry = createTelemetry({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: "http://c:4318", OTEL_SERVICE_NAME: "hold-desk-mcp", OTEL_RESOURCE_ATTRIBUTES: "org.repo=release-hold-desk-mcp" },
    fetchImpl: async (u, i) => { posts.push(JSON.parse(i.body)); return { ok: true }; } });
  const erpFetch = async (url, init) => { erpHeaders.push(init.headers); return { ok: true, json: async () => ({ id: "C-1" }) }; };
  const server = createServer(erpClient("http://erp", erpFetch, telemetry.traceHeaders), telemetry);
  await new Promise((r) => server.listen(0, r));
  try {
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    await fetch(`http://127.0.0.1:${server.address().port}/mcp`, { method: "POST", headers: { traceparent: `00-${traceId}-00f067aa0ba902b7-01` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_customer_credit", arguments: { customerId: "C-1" } } }) });
    await telemetry.flush();
    const span = posts[0].resourceSpans[0].scopeSpans[0].spans[0];
    assert.equal(span.name, "mcp tools/call get_customer_credit");
    assert.equal(span.traceId, traceId);
    const attr = (k) => span.attributes.find((a) => a.key === k).value.stringValue;
    assert.equal(attr("mcp.method.name"), "tools/call");
    assert.equal(attr("gen_ai.tool.name"), "get_customer_credit");
    assert.match(erpHeaders[0].traceparent, new RegExp(`^00-${traceId}-${span.spanId}-01$`));
  } finally { server.close(); }
});

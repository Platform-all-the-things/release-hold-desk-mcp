import test from "node:test";
import assert from "node:assert/strict";
import { handleRpc } from "../src/mcp.mjs";
import { tools } from "../src/tools.mjs";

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
test("add_hold_note posts as the agent author", async () => {
  await rpc("tools/call", { name: "add_hold_note", arguments: { holdId: "H-2001", text: "recommend release" } });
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

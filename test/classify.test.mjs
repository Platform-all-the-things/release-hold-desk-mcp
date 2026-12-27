import test from "node:test";
import assert from "node:assert/strict";
import { handleRpc } from "../src/mcp.mjs";
import { loadPolicy, filter, clearance } from "../src/classify.mjs";

const policy = loadPolicy();
// Field lists mirror the release-erp-mock seed data and responses. A new ERP field must be labelled
// in data-classification.json or this test (and the runtime) treats it as unclassified.
const customer = { id: "C-1002", name: "Contoso Marine Supply", creditLimit: 120000, openExposure: 131500, riskTier: "C", paymentTerms: "NET45", region: "APAC", overdueCount: 2, overdueAmount: 87500 };
const invoice = { id: "INV-9003", customerId: "C-1002", amount: 56000, dueDate: "2026-10-15", status: "overdue" };
const order = { id: "SO-5007", customerId: "C-1001", total: 22000, currency: "USD", lines: 3, requestedShip: "2026-12-30", discountPct: 13, discountLimitPct: 10 };
const hold = { id: "H-2002", orderId: "SO-5002", customerId: "C-1002", stage: "credit", reason: "x", status: "open", createdAt: "2026-12-17T09:30:00Z", notes: [{ author: "a", text: "t", at: "2026-12-17T10:00:00Z" }] };
const fixtures = { customer, invoice, order, hold };

test("every field the ERP returns is classified", () => {
  for (const [res, v] of Object.entries(fixtures)) {
    const r = filter(policy, res, v, { role: "auditor", agent: "hold-desk-credit" });
    assert.deepEqual(r.report.unclassified, [], res);
  }
});
test("matrix: role x agent gives the intersection", () => {
  const credit = (role, agent) => Object.keys(filter(policy, "customer", customer, { role, agent }).value);
  assert.ok(!credit("clerk", "hold-desk-credit").includes("creditLimit"), "clerk cannot see confidential fields even through a confidential agent");
  assert.ok(credit("clerk", "hold-desk-credit").includes("name"));
  assert.ok(credit("approver", "hold-desk-credit").includes("creditLimit"));
  assert.ok(credit("auditor", "hold-desk-credit").includes("creditLimit"), "an auditor is capped by the agent's confidential clearance");
  assert.ok(!credit("auditor", "hold-desk-credit").includes("restricted"));
});
test("fail closed: unknown role, unknown agent, missing identity give nothing", () => {
  for (const ctx of [{}, { role: "approver" }, { agent: "hold-desk-credit" }, { role: "root", agent: "hold-desk-credit" }, { role: "approver", agent: "rogue-agent" }]) {
    assert.equal(clearance(policy, ctx), -1);
    assert.deepEqual(filter(policy, "customer", customer, ctx).value, {});
  }
});
test("unlabelled field is dropped and reported, not passed through", () => {
  const r = filter(policy, "customer", { ...customer, taxId: "99-999" }, { role: "approver", agent: "hold-desk-credit" });
  assert.equal(r.value.taxId, undefined);
  assert.deepEqual(r.report.unclassified, ["customer.taxId"]);
});
test("nested notes are filtered by their own labels", () => {
  const clerk = filter(policy, "hold", { ...hold, notes: [{ author: "a", text: "t", ssn: "x" }] }, { role: "clerk", agent: "hold-desk-credit" });
  assert.deepEqual(clerk.value.notes, [{}]);
  assert.deepEqual(clerk.report.unclassified, ["note.ssn"]);
  const approver = filter(policy, "hold", { ...hold, notes: [{ author: "a", text: "t", ssn: "x" }] }, { role: "approver", agent: "hold-desk-credit" });
  assert.deepEqual(approver.value.notes, [{ author: "a", text: "t" }]);
  assert.deepEqual(approver.report.unclassified, ["note.ssn"]);
});
test("end to end over MCP: clerk gets no limit, approver does, no headers gets nothing", async () => {
  const erp = { get: async () => customer, post: async () => ({}) };
  const call = (ctx) => handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_customer_credit", arguments: { customerId: "C-1002" } } }, erp, ctx);
  const clerk = (await call({ role: "clerk", agent: "hold-desk-credit" })).result.structuredContent;
  assert.equal(clerk.creditLimit, undefined); assert.equal(clerk.name, "<untrusted_data>Contoso Marine Supply</untrusted_data>");
  assert.equal((await call({ role: "approver", agent: "hold-desk-credit" })).result.structuredContent.creditLimit, 120000);
  assert.deepEqual((await call({})).result.structuredContent, {});
});
test("list results keep the wrapper and filter each item", async () => {
  const erp = { get: async () => ({ items: [invoice, invoice] }) };
  const r = await handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_customer_invoices", arguments: { customerId: "C-1002" } } }, erp, { role: "clerk", agent: "hold-desk-credit" });
  assert.equal(r.result.structuredContent.items.length, 2);
  assert.equal(r.result.structuredContent.items[0].amount, undefined);
});
test("the filter callback reports what was dropped", async () => {
  const seen = [];
  const erp = { get: async () => customer };
  await handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_customer_credit", arguments: { customerId: "C-1002" } } }, erp, { role: "clerk", agent: "hold-desk-credit" }, (e) => seen.push(e));
  assert.ok(seen[0].dropped.includes("customer.creditLimit"));
});

test("collections-agent gets only credit, invoice, hold, and note fields (drops region and order)", () => {
  const approverCustomer = filter(policy, "customer", customer, { role: "approver", agent: "collections-agent" });
  assert.deepEqual(
    Object.keys(approverCustomer.value).sort(),
    ["creditLimit", "id", "name", "openExposure", "overdueAmount", "overdueCount", "paymentTerms", "riskTier"],
  );
  assert.ok(approverCustomer.report.dropped.includes("customer.region"));

  const clerkCustomer = filter(policy, "customer", customer, { role: "clerk", agent: "collections-agent" });
  assert.equal(clerkCustomer.value.creditLimit, undefined);
  assert.equal(clerkCustomer.value.name, "Contoso Marine Supply");

  const approverInvoice = filter(policy, "invoice", invoice, { role: "approver", agent: "collections-agent" });
  assert.equal(approverInvoice.value.amount, 56000);
  const clerkInvoice = filter(policy, "invoice", invoice, { role: "clerk", agent: "collections-agent" });
  assert.equal(clerkInvoice.value.amount, undefined);

  const approverOrder = filter(policy, "order", order, { role: "approver", agent: "collections-agent" });
  assert.deepEqual(approverOrder.value, {});

  const approverHold = filter(policy, "hold", hold, { role: "approver", agent: "collections-agent" });
  assert.deepEqual(approverHold.value.notes, hold.notes);
});

test("quote-desk-agent gets only riskTier from customer and pricing fields from order (drops invoices and credit exposure)", () => {
  const approverCustomer = filter(policy, "customer", customer, { role: "approver", agent: "quote-desk-agent" });
  assert.deepEqual(Object.keys(approverCustomer.value).sort(), ["id", "name", "riskTier"]);
  for (const field of ["customer.creditLimit", "customer.openExposure", "customer.overdueCount", "customer.overdueAmount", "customer.paymentTerms", "customer.region"]) {
    assert.ok(approverCustomer.report.dropped.includes(field), `expected ${field} to be dropped`);
  }

  const clerkCustomer = filter(policy, "customer", customer, { role: "clerk", agent: "quote-desk-agent" });
  assert.deepEqual(Object.keys(clerkCustomer.value).sort(), ["id", "name"]);

  const approverOrder = filter(policy, "order", order, { role: "approver", agent: "quote-desk-agent" });
  assert.deepEqual(Object.keys(approverOrder.value).sort(), ["currency", "customerId", "discountPct", "id", "lines", "total"]);
  assert.ok(approverOrder.report.dropped.includes("order.requestedShip"));
  assert.ok(approverOrder.report.dropped.includes("order.discountLimitPct"));

  const clerkOrder = filter(policy, "order", order, { role: "clerk", agent: "quote-desk-agent" });
  assert.equal(clerkOrder.value.discountPct, undefined);
  assert.equal(clerkOrder.value.total, undefined);

  const approverInvoice = filter(policy, "invoice", invoice, { role: "approver", agent: "quote-desk-agent" });
  assert.deepEqual(approverInvoice.value, {});
});

test("hold-desk-agent sees credit and pricing confidential fields for approver but not clerk", () => {
  assert.equal(filter(policy, "customer", customer, { role: "approver", agent: "hold-desk-agent" }).value.creditLimit, 120000);
  assert.equal(filter(policy, "order", order, { role: "approver", agent: "hold-desk-agent" }).value.discountPct, 13);
  assert.equal(filter(policy, "customer", customer, { role: "clerk", agent: "hold-desk-agent" }).value.creditLimit, undefined);
  assert.equal(filter(policy, "order", order, { role: "clerk", agent: "hold-desk-agent" }).value.discountPct, undefined);
});

test("o2c-orchestrator sees zero fields across all resources", () => {
  for (const role of ["approver", "auditor"]) {
    for (const [res, sample] of Object.entries({ ...fixtures, note: hold.notes[0] })) {
      assert.deepEqual(filter(policy, res, sample, { role, agent: "o2c-orchestrator" }).value, {}, `${role} ${res}`);
    }
  }
});

test("unclassified fields remain reported for agents with field allowlists", () => {
  for (const agent of ["collections-agent", "quote-desk-agent"]) {
    const r = filter(policy, "customer", { ...customer, taxId: "99-999" }, { role: "approver", agent });
    assert.equal(r.value.taxId, undefined);
    assert.deepEqual(r.report.unclassified, ["customer.taxId"], agent);
  }
});


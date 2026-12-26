import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGrantEnforcer } from "../src/grants.mjs";
import { handleRpc } from "../src/mcp.mjs";
import { createServer } from "../src/server.mjs";
import { createTelemetry } from "../src/telemetry.mjs";
import { erpClient } from "../src/erp.mjs";

function makeTempRegistry(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "mcp-grants-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "skills", "credit"), { recursive: true });
  mkdirSync(path.join(dir, "skills", "pricing"), { recursive: true });
  mkdirSync(path.join(dir, "agents", "hold-desk-agent"), { recursive: true });

  writeFileSync(path.join(dir, "stages.yaml"), [
    "stages:",
    "  - { name: credit, enabled: true, skill: hold-desk-credit }",
    "  - { name: pricing, enabled: true, skill: hold-desk-pricing }",
    "  - { name: inventory, enabled: false }",
    "",
  ].join("\n"));

  writeFileSync(path.join(dir, "skills", "credit", "skill.yaml"), [
    "apiVersion: registry.platform-all-the-things/v1",
    "kind: Skill",
    "metadata:",
    "  name: hold-desk-credit",
    "  version: 0.1.0",
    "spec:",
    "  stage: credit",
    "  tools:",
    "    - get_hold",
    "    - get_customer_credit",
    "    - get_order",
    "    - add_hold_note",
    "",
  ].join("\n"));

  writeFileSync(path.join(dir, "skills", "pricing", "skill.yaml"), [
    "apiVersion: registry.platform-all-the-things/v1",
    "kind: Skill",
    "metadata:",
    "  name: hold-desk-pricing",
    "  version: 0.1.0",
    "spec:",
    "  stage: pricing",
    "  tools:",
    "    - get_hold",
    "    - get_order",
    "    - add_hold_note",
    "",
  ].join("\n"));

  writeFileSync(path.join(dir, "agents", "hold-desk-agent", "agent.yaml"), [
    "kind: Agent",
    "name: hold-desk-agent",
    "version: 0.1.0",
    "owner: {team: order-to-cash, contact: otc-owners}",
    "stage: credit",
    "enabled: true",
    "modelRoute: default",
    "skills:",
    "  - {name: hold-desk-credit, version: \"0.x\"}",
    "  - {name: hold-desk-pricing, version: \"0.x\"}",
    "toolGrants:",
    "  - get_hold",
    "  - get_customer_credit",
    "  - get_order",
    "  - add_hold_note",
    "guardrails:",
    "  humanDecides: true",
    "  maxToolCallsPerRun: 8",
    "  writeTools: [add_hold_note]",
    "",
  ].join("\n"));

  return dir;
}

function makeFakeErp() {
  const calls = [];
  const erp = {
    get: async (p) => { calls.push(["GET", p]); return { id: "C-1001", name: "Northwind", creditLimit: 250000 }; },
    post: async (p, b) => { calls.push(["POST", p, b]); return { ok: true }; },
  };
  return { erp, calls };
}

const callTool = (erp, grants, name, args, ctx, onGrantDenied) =>
  handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, erp, ctx, () => {}, { grants, onGrantDenied });

test("grant enforcer is disabled by default when no source is configured", () => {
  const g = createGrantEnforcer({});
  assert.equal(g.enabled, false);
  assert.deepEqual(g.check("get_customer_credit", {}), { allowed: true });
});

test("skill-based enforcement allows granted tools and denies ungranted tools without hitting ERP", async (t) => {
  const dir = makeTempRegistry(t);
  const grants = createGrantEnforcer({ registryDir: dir });
  const { erp, calls } = makeFakeErp();

  const ok = await callTool(erp, grants, "get_customer_credit", { customerId: "C-1001" }, { role: "approver", agent: "hold-desk-credit" });
  assert.equal(ok.error, undefined);
  assert.equal(calls.length, 1);

  const denied = await callTool(erp, grants, "get_customer_credit", { customerId: "C-1001" }, { role: "approver", agent: "hold-desk-pricing" });
  assert.equal(denied.error.code, -32003);
  assert.equal(denied.error.data.code, "GRANT_DENIED");
  assert.equal(denied.error.data.reason, "tool_not_granted");
  assert.equal(calls.length, 1, "ERP must not be called on denied tool");
});

test("kill switch: removing a tool from skill.yaml denies next request while other skills keep working", async (t) => {
  const dir = makeTempRegistry(t);
  const grants = createGrantEnforcer({ registryDir: dir });
  const { erp, calls } = makeFakeErp();
  const events = [];

  const before = await callTool(erp, grants, "get_customer_credit", { customerId: "C-1001" }, { role: "approver", agent: "hold-desk-credit" });
  assert.equal(before.error, undefined);

  // Remove get_customer_credit from credit skill grant.
  const creditPath = path.join(dir, "skills", "credit", "skill.yaml");
  writeFileSync(creditPath, [
    "apiVersion: registry.platform-all-the-things/v1",
    "kind: Skill",
    "metadata:",
    "  name: hold-desk-credit",
    "  version: 0.1.0",
    "spec:",
    "  stage: credit",
    "  tools:",
    "    - get_hold",
    "    - get_order",
    "    - add_hold_note",
    "",
  ].join("\n"));

  const denied = await callTool(erp, grants, "get_customer_credit", { customerId: "C-1001" }, { role: "approver", agent: "hold-desk-credit" }, (e) => events.push(e));
  assert.equal(denied.error.code, -32003);
  assert.equal(denied.error.data.reason, "tool_not_granted");
  assert.equal(calls.length, 1);
  assert.equal(events.length, 1);
  assert.equal(events[0].tool, "get_customer_credit");

  // Other tools on credit and pricing continue working.
  const creditHold = await callTool(erp, grants, "get_hold", { holdId: "H-2001" }, { role: "approver", agent: "hold-desk-credit" });
  assert.equal(creditHold.error, undefined);
  const pricingOrder = await callTool(erp, grants, "get_order", { orderId: "SO-5006" }, { role: "approver", agent: "hold-desk-pricing" });
  assert.equal(pricingOrder.error, undefined);
  assert.equal(calls.length, 3);
});

test("kill switch: disabling a stage in stages.yaml denies that stage while other stages keep working", async (t) => {
  const dir = makeTempRegistry(t);
  const grants = createGrantEnforcer({ registryDir: dir });
  const { erp, calls } = makeFakeErp();

  writeFileSync(path.join(dir, "stages.yaml"), [
    "stages:",
    "  - { name: credit, enabled: false, skill: hold-desk-credit }",
    "  - { name: pricing, enabled: true, skill: hold-desk-pricing }",
    "",
  ].join("\n"));

  const denied = await callTool(erp, grants, "get_hold", { holdId: "H-2001" }, { role: "approver", agent: "hold-desk-credit" });
  assert.equal(denied.error.code, -32003);
  assert.equal(denied.error.data.reason, "stage_disabled");
  assert.equal(denied.error.data.detail, "credit");
  assert.equal(calls.length, 0);

  const pricingOk = await callTool(erp, grants, "get_order", { orderId: "SO-5006" }, { role: "approver", agent: "hold-desk-pricing" });
  assert.equal(pricingOk.error, undefined);
  assert.equal(calls.length, 1);
});

test("kill switch: agent.yaml enabled, toolGrants, and underlying skill checks", async (t) => {
  const dir = makeTempRegistry(t);
  const grants = createGrantEnforcer({ registryDir: dir });
  const { erp, calls } = makeFakeErp();
  const agentPath = path.join(dir, "agents", "hold-desk-agent", "agent.yaml");

  // Allowed when agent is enabled, tool is in toolGrants, and skill grants it.
  const ok = await callTool(erp, grants, "get_customer_credit", { customerId: "C-1001" }, { role: "approver", agent: "hold-desk-agent" });
  assert.equal(ok.error, undefined);
  assert.equal(calls.length, 1);

  // Flip enabled: false on agent.
  writeFileSync(agentPath, [
    "kind: Agent",
    "name: hold-desk-agent",
    "enabled: false",
    "skills:",
    "  - {name: hold-desk-credit, version: \"0.x\"}",
    "toolGrants: [get_customer_credit]",
    "",
  ].join("\n"));
  const disabled = await callTool(erp, grants, "get_customer_credit", { customerId: "C-1001" }, { role: "approver", agent: "hold-desk-agent" });
  assert.equal(disabled.error.data.reason, "agent_disabled");
  assert.equal(calls.length, 1);

  // Re-enable agent, remove tool from toolGrants.
  writeFileSync(agentPath, [
    "kind: Agent",
    "name: hold-desk-agent",
    "enabled: true",
    "skills:",
    "  - {name: hold-desk-credit, version: \"0.x\"}",
    "toolGrants: [get_hold]",
    "",
  ].join("\n"));
  const notInAgent = await callTool(erp, grants, "get_customer_credit", { customerId: "C-1001" }, { role: "approver", agent: "hold-desk-agent" });
  assert.equal(notInAgent.error.data.reason, "tool_not_granted_to_agent");
  assert.equal(calls.length, 1);

  // Re-add tool to agent toolGrants, remove from underlying skill.
  writeFileSync(agentPath, [
    "kind: Agent",
    "name: hold-desk-agent",
    "enabled: true",
    "skills:",
    "  - {name: hold-desk-credit, version: \"0.x\"}",
    "toolGrants: [get_hold, get_customer_credit]",
    "",
  ].join("\n"));
  writeFileSync(path.join(dir, "skills", "credit", "skill.yaml"), [
    "kind: Skill",
    "metadata:",
    "  name: hold-desk-credit",
    "spec:",
    "  stage: credit",
    "  tools: [get_hold]",
    "",
  ].join("\n"));
  const notInSkill = await callTool(erp, grants, "get_customer_credit", { customerId: "C-1001" }, { role: "approver", agent: "hold-desk-agent" });
  assert.equal(notInSkill.error.data.reason, "tool_not_granted_by_enabled_skill");
  assert.equal(calls.length, 1);
});

test("fail closed on missing identity, unknown caller, and malformed/missing GRANTS_FILE", async (t) => {
  const dir = makeTempRegistry(t);
  const grants = createGrantEnforcer({ registryDir: dir });
  const { erp, calls } = makeFakeErp();

  const missing = await callTool(erp, grants, "get_hold", { holdId: "H-2001" }, { role: "approver" });
  assert.equal(missing.error.data.reason, "missing_identity");

  const unknown = await callTool(erp, grants, "get_hold", { holdId: "H-2001" }, { role: "approver", agent: "rogue-agent" });
  assert.equal(unknown.error.data.reason, "unknown_caller");

  const badFile = path.join(dir, "bad-grants.json");
  writeFileSync(badFile, "{ not-json");
  const badGrants = createGrantEnforcer({ grantsFile: badFile });
  const broken = await callTool(erp, badGrants, "get_hold", { holdId: "H-2001" }, { role: "approver", agent: "hold-desk-credit" });
  assert.equal(broken.error.data.reason, "policy_load_error");

  const missingGrants = createGrantEnforcer({ grantsFile: path.join(dir, "does-not-exist.json") });
  const absent = await callTool(erp, missingGrants, "get_hold", { holdId: "H-2001" }, { role: "approver", agent: "hold-desk-credit" });
  assert.equal(absent.error.data.reason, "policy_load_error");
  assert.equal(calls.length, 0);
});

test("GRANTS_FILE JSON mode enforces and hot-reloads", async (t) => {
  const dir = makeTempRegistry(t);
  const file = path.join(dir, "grants.json");
  writeFileSync(file, JSON.stringify({
    stages: { credit: { enabled: true } },
    skills: { "hold-desk-credit": { stage: "credit", tools: ["get_hold", "get_customer_credit"] } },
  }));
  const grants = createGrantEnforcer({ grantsFile: file });
  const { erp, calls } = makeFakeErp();

  assert.equal((await callTool(erp, grants, "get_customer_credit", { customerId: "C-1001" }, { role: "approver", agent: "hold-desk-credit" })).error, undefined);
  writeFileSync(file, JSON.stringify({
    stages: { credit: { enabled: true } },
    skills: { "hold-desk-credit": { stage: "credit", tools: ["get_hold"] } },
  }));
  const denied = await callTool(erp, grants, "get_customer_credit", { customerId: "C-1001" }, { role: "approver", agent: "hold-desk-credit" });
  assert.equal(denied.error.data.reason, "tool_not_granted");
  assert.equal(calls.length, 1);
});

test("end-to-end HTTP server records denial span attributes and never calls ERP", async (t) => {
  const dir = makeTempRegistry(t);
  const grants = createGrantEnforcer({ registryDir: dir });
  const posts = [];
  let erpCalls = 0;
  const telemetry = createTelemetry({
    env: { OTEL_EXPORTER_OTLP_ENDPOINT: "http://c:4318", OTEL_SERVICE_NAME: "hold-desk-mcp", OTEL_RESOURCE_ATTRIBUTES: "org.repo=release-hold-desk-mcp" },
    fetchImpl: async (_u, i) => { posts.push(JSON.parse(i.body)); return { ok: true }; },
  });
  const erp = erpClient("http://erp", async () => { erpCalls++; return { ok: true, json: async () => ({}) }; }, telemetry.traceHeaders);
  const server = createServer(erp, telemetry, grants);
  await new Promise((r) => server.listen(0, r));
  t.after(() => server.close());

  const res = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-user-role": "approver",
      "x-agent-name": "hold-desk-pricing",
      "x-correlation-id": "corr-grant-deny-1",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "get_customer_credit", arguments: { customerId: "C-1001" } } }),
  });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.error.code, -32003);
  assert.equal(body.error.data.reason, "tool_not_granted");
  assert.equal(body.error.data.correlationId, "corr-grant-deny-1");
  assert.equal(erpCalls, 0);

  await telemetry.flush();
  const span = posts[0].resourceSpans[0].scopeSpans[0].spans[0];
  assert.equal(span.status.code, 2);
  const attr = (k) => span.attributes.find((a) => a.key === k)?.value.stringValue;
  assert.equal(attr("policy.decision"), "deny");
  assert.equal(attr("policy.deny_reason"), "tool_not_granted");
  assert.equal(attr("gen_ai.tool.name"), "get_customer_credit");
  assert.equal(attr("gen_ai.agent.name"), "hold-desk-pricing");
  assert.equal(attr("org.correlation_id"), "corr-grant-deny-1");
});

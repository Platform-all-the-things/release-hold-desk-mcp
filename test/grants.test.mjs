import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
    "owner: {team: platform-foundation, contact: \"@Platform-all-the-things/platform-foundation\"}",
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

test("grant enforcer fails closed by default when no source is configured", () => {
  const g = createGrantEnforcer({});
  assert.equal(g.enabled, true);
  assert.equal(g.check("get_customer_credit", {}).allowed, false);
  assert.equal(g.check("get_customer_credit", {}).reason, "policy_not_configured");
  const off = createGrantEnforcer({ allowDisabled: true });
  assert.equal(off.enabled, false);
  assert.deepEqual(off.check("get_customer_credit", {}), { allowed: true });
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
  assert.equal(denied.error.data.source, undefined);
  assert.equal(denied.error.data.detail, undefined);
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

test("real backend headers (x-agent-name: hold-desk-<stage>) enforce agent.yaml enabled and toolGrants", async (t) => {
  const dir = makeTempRegistry(t);
  // Mirror real Task A agents/hold-desk-agent/agent.yaml (omits list_open_holds).
  const agentPath = path.join(dir, "agents", "hold-desk-agent", "agent.yaml");
  writeFileSync(agentPath, [
    "kind: Agent",
    "name: hold-desk-agent",
    "version: 0.1.0",
    "enabled: true",
    "modelRoute: default",
    "skills:",
    "  - { name: hold-desk-credit, version: \"0.x\" }",
    "  - { name: hold-desk-pricing, version: \"0.x\" }",
    "toolGrants:",
    "  - get_hold",
    "  - get_customer_credit",
    "  - get_order",
    "  - list_customer_invoices",
    "  - add_hold_note",
    "",
  ].join("\n"));
  // Add list_open_holds to credit skill to prove agent toolGrants still narrows it.
  writeFileSync(path.join(dir, "skills", "credit", "skill.yaml"), [
    "kind: Skill",
    "metadata:",
    "  name: hold-desk-credit",
    "spec:",
    "  stage: credit",
    "  tools: [list_open_holds, get_hold, get_customer_credit, get_order, add_hold_note]",
    "",
  ].join("\n"));

  const grants = createGrantEnforcer({ registryDir: dir });
  let erpCalls = 0;
  const erp = erpClient("http://erp", async () => { erpCalls++; return { ok: true, json: async () => ({ id: "H-2001" }) }; });
  const server = createServer(erp, createTelemetry({ env: {} }), grants);
  await new Promise((r) => server.listen(0, r));
  t.after(() => server.close());

  const backendCall = async (stage, tool, args) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-user-role": "approver",
        "x-agent-name": `hold-desk-${stage}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
    });
    return res.json();
  };

  // Baseline: granted in both skill and agent works; list_open_holds (skill only) is denied by agent toolGrants.
  assert.equal((await backendCall("credit", "get_customer_credit", { customerId: "C-1001" })).error, undefined);
  assert.equal((await backendCall("pricing", "get_order", { orderId: "SO-5006" })).error, undefined);
  const narrowedAtStart = await backendCall("credit", "list_open_holds", { stage: "credit" });
  assert.equal(narrowedAtStart.error.code, -32003);
  assert.equal(narrowedAtStart.error.data.reason, "tool_not_granted_to_agent");
  assert.equal(erpCalls, 2);

  // Flip enabled: false on hold-desk-agent -> BOTH credit and pricing backend headers are denied.
  writeFileSync(agentPath, [
    "kind: Agent",
    "name: hold-desk-agent",
    "enabled: false",
    "skills:",
    "  - { name: hold-desk-credit, version: \"0.x\" }",
    "  - { name: hold-desk-pricing, version: \"0.x\" }",
    "toolGrants: [get_hold, get_customer_credit, get_order, list_customer_invoices, add_hold_note]",
    "",
  ].join("\n"));
  const creditOff = await backendCall("credit", "get_hold", { holdId: "H-2001" });
  assert.equal(creditOff.error.code, -32003);
  assert.equal(creditOff.error.data.reason, "agent_disabled");
  assert.equal(creditOff.error.data.detail, undefined);
  assert.equal(creditOff.error.data.source, undefined);
  const pricingOff = await backendCall("pricing", "get_order", { orderId: "SO-5006" });
  assert.equal(pricingOff.error.code, -32003);
  assert.equal(pricingOff.error.data.reason, "agent_disabled");
  assert.equal(erpCalls, 2, "disabled agent must not reach ERP via backend headers");

  // Re-enable agent, narrow toolGrants to remove get_customer_credit -> only that call is denied.
  writeFileSync(agentPath, [
    "kind: Agent",
    "name: hold-desk-agent",
    "enabled: true",
    "skills:",
    "  - { name: hold-desk-credit, version: \"0.x\" }",
    "  - { name: hold-desk-pricing, version: \"0.x\" }",
    "toolGrants: [get_hold, get_order, add_hold_note]",
    "",
  ].join("\n"));
  const creditNarrowed = await backendCall("credit", "get_customer_credit", { customerId: "C-1001" });
  assert.equal(creditNarrowed.error.code, -32003);
  assert.equal(creditNarrowed.error.data.reason, "tool_not_granted_to_agent");
  assert.equal((await backendCall("credit", "get_hold", { holdId: "H-2001" })).error, undefined);
  assert.equal((await backendCall("pricing", "get_order", { orderId: "SO-5006" })).error, undefined);
  assert.equal(erpCalls, 4);

  // Skill not owned by any declared agent fails closed when agents/ is present.
  writeFileSync(agentPath, [
    "kind: Agent",
    "name: hold-desk-agent",
    "enabled: true",
    "skills:",
    "  - { name: hold-desk-pricing, version: \"0.x\" }",
    "toolGrants: [get_hold, get_order, add_hold_note]",
    "",
  ].join("\n"));
  const unowned = await backendCall("credit", "get_hold", { holdId: "H-2001" });
  assert.equal(unowned.error.code, -32003);
  assert.equal(unowned.error.data.reason, "no_owning_agent");
  assert.equal(erpCalls, 4);
});

test("GRANTS_FILE enforces agent disable and narrowing on real backend headers", async (t) => {
  const dir = makeTempRegistry(t);
  const file = path.join(dir, "grants.json");
  const writePolicy = (agentEnabled, toolGrants) => writeFileSync(file, JSON.stringify({
    stages: { credit: { enabled: true }, pricing: { enabled: true } },
    skills: {
      "hold-desk-credit": { stage: "credit", tools: ["get_hold", "get_customer_credit", "get_order"] },
      "hold-desk-pricing": { stage: "pricing", tools: ["get_hold", "get_order"] },
    },
    agents: {
      "hold-desk-agent": {
        enabled: agentEnabled,
        stage: null,
        skills: ["hold-desk-credit", "hold-desk-pricing"],
        toolGrants,
      },
    },
  }));
  const grants = createGrantEnforcer({ grantsFile: file });
  const { erp, calls } = makeFakeErp();

  writePolicy(true, ["get_hold", "get_customer_credit", "get_order"]);
  assert.equal((await callTool(erp, grants, "get_customer_credit", { customerId: "C-1001" }, { role: "approver", agent: "hold-desk-credit" })).error, undefined);

  writePolicy(false, ["get_hold", "get_customer_credit", "get_order"]);
  const off = await callTool(erp, grants, "get_customer_credit", { customerId: "C-1001" }, { role: "approver", agent: "hold-desk-credit" });
  assert.equal(off.error.data.reason, "agent_disabled");

  writePolicy(true, ["get_hold", "get_order"]);
  const narrowed = await callTool(erp, grants, "get_customer_credit", { customerId: "C-1001" }, { role: "approver", agent: "hold-desk-credit" });
  assert.equal(narrowed.error.data.reason, "tool_not_granted_to_agent");
  assert.equal((await callTool(erp, grants, "get_order", { orderId: "SO-5006" }, { role: "approver", agent: "hold-desk-pricing" })).error, undefined);
  assert.equal(calls.length, 2);
});

test("kagent header (x-agent-name: hold-desk-agent) enforces toolGrants, missing identity, and disable", async (t) => {
  const dir = makeTempRegistry(t);
  const agentPath = path.join(dir, "agents", "hold-desk-agent", "agent.yaml");
  writeFileSync(agentPath, [
    "kind: Agent",
    "name: hold-desk-agent",
    "version: 0.1.0",
    "enabled: true",
    "modelRoute: default",
    "skills:",
    "  - { name: hold-desk-credit, version: \"0.x\" }",
    "  - { name: hold-desk-pricing, version: \"0.x\" }",
    "toolGrants:",
    "  - get_hold",
    "  - get_customer_credit",
    "  - get_order",
    "  - list_customer_invoices",
    "  - add_hold_note",
    "",
  ].join("\n"));
  // Include list_open_holds in the credit skill so the denial proves agent toolGrants narrows it.
  writeFileSync(path.join(dir, "skills", "credit", "skill.yaml"), [
    "kind: Skill",
    "metadata:",
    "  name: hold-desk-credit",
    "spec:",
    "  stage: credit",
    "  tools: [list_open_holds, get_hold, get_customer_credit, get_order, add_hold_note]",
    "",
  ].join("\n"));

  const grants = createGrantEnforcer({ registryDir: dir });
  let erpCalls = 0;
  const erp = erpClient("http://erp", async () => { erpCalls++; return { ok: true, json: async () => ({ id: "H-2001" }) }; });
  const server = createServer(erp, createTelemetry({ env: {} }), grants);
  await new Promise((r) => server.listen(0, r));
  t.after(() => server.close());

  const kagentCall = async (agentHeader, tool, args) => {
    const headers = { "content-type": "application/json", "x-user-role": "approver" };
    if (agentHeader !== null) headers["x-agent-name"] = agentHeader;
    const res = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
    });
    return res.json();
  };

  assert.equal((await kagentCall("hold-desk-agent", "get_customer_credit", { customerId: "C-1001" })).error, undefined);
  assert.equal((await kagentCall("hold-desk-agent", "get_order", { orderId: "SO-5006" })).error, undefined);
  assert.equal(erpCalls, 2);

  const narrowed = await kagentCall("hold-desk-agent", "list_open_holds", { stage: "credit" });
  assert.equal(narrowed.error.code, -32003);
  assert.equal(narrowed.error.data.reason, "tool_not_granted_to_agent");
  assert.equal(erpCalls, 2);

  // Omitting x-agent-name (what kagent sent before headersFrom) fails closed.
  const noHeader = await kagentCall(null, "get_hold", { holdId: "H-2001" });
  assert.equal(noHeader.error.code, -32003);
  assert.equal(noHeader.error.data.reason, "missing_identity");
  assert.equal(erpCalls, 2);

  // Disabling hold-desk-agent denies kagent header immediately.
  writeFileSync(agentPath, [
    "kind: Agent",
    "name: hold-desk-agent",
    "enabled: false",
    "skills:",
    "  - { name: hold-desk-credit, version: \"0.x\" }",
    "  - { name: hold-desk-pricing, version: \"0.x\" }",
    "toolGrants: [get_hold, get_customer_credit, get_order, list_customer_invoices, add_hold_note]",
    "",
  ].join("\n"));
  const disabled = await kagentCall("hold-desk-agent", "get_customer_credit", { customerId: "C-1001" });
  assert.equal(disabled.error.code, -32003);
  assert.equal(disabled.error.data.reason, "agent_disabled");
  assert.equal(erpCalls, 2);
});

test("GRANTS_FILE hot-reloads on Kubernetes ConfigMap atomic symlink swap", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "mcp-cm-swap-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "v1"));
  mkdirSync(path.join(dir, "v2"));

  const makePolicy = (enabled) => JSON.stringify({
    stages: { credit: { enabled: true }, pricing: { enabled: true } },
    skills: {
      "hold-desk-credit": { stage: "credit", tools: ["get_hold", "get_customer_credit"] },
      "hold-desk-pricing": { stage: "pricing", tools: ["get_hold", "get_order"] },
    },
    agents: {
      "hold-desk-agent": {
        enabled,
        stage: null,
        skills: ["hold-desk-credit", "hold-desk-pricing"],
        toolGrants: ["get_hold", "get_customer_credit", "get_order"],
      },
    },
  });

  writeFileSync(path.join(dir, "v1", "grants.json"), makePolicy(true));
  writeFileSync(path.join(dir, "v2", "grants.json"), makePolicy(false));
  symlinkSync("v1", path.join(dir, "..data"));
  symlinkSync(path.join("..data", "grants.json"), path.join(dir, "grants.json"));

  const grants = createGrantEnforcer({ grantsFile: path.join(dir, "grants.json") });
  const { erp, calls } = makeFakeErp();

  assert.equal((await callTool(erp, grants, "get_customer_credit", { customerId: "C-1001" }, { role: "approver", agent: "hold-desk-credit" })).error, undefined);
  assert.equal(calls.length, 1);

  // Atomically replace ..data symlink (same pattern kubelet uses for ConfigMap volumes without subPath).
  symlinkSync("v2", path.join(dir, "..data_tmp"));
  renameSync(path.join(dir, "..data_tmp"), path.join(dir, "..data"));

  const denied = await callTool(erp, grants, "get_customer_credit", { customerId: "C-1001" }, { role: "approver", agent: "hold-desk-credit" });
  assert.equal(denied.error.code, -32003);
  assert.equal(denied.error.data.reason, "agent_disabled");
  assert.equal(calls.length, 1);
});

test("named agents (collections-agent, quote-desk-agent, o2c-orchestrator) are governed independently and respect skill enabled: false", async (t) => {
  const dir = makeTempRegistry(t);
  mkdirSync(path.join(dir, "skills", "collections"), { recursive: true });
  mkdirSync(path.join(dir, "skills", "quote"), { recursive: true });
  mkdirSync(path.join(dir, "agents", "collections-agent"), { recursive: true });
  mkdirSync(path.join(dir, "agents", "quote-desk-agent"), { recursive: true });
  mkdirSync(path.join(dir, "agents", "o2c-orchestrator"), { recursive: true });

  writeFileSync(path.join(dir, "skills", "collections", "skill.yaml"), [
    "kind: Skill",
    "metadata:",
    "  name: collections-dunning",
    "spec:",
    "  stage: collections",
    "  tools: [list_open_holds, get_hold, get_customer_credit, list_customer_invoices, add_hold_note]",
    "",
  ].join("\n"));

  const quoteSkillPath = path.join(dir, "skills", "quote", "skill.yaml");
  const writeQuoteSkill = (enabled) => writeFileSync(quoteSkillPath, [
    "kind: Skill",
    "metadata:",
    "  name: quote-desk-pricing",
    "spec:",
    "  stage: quote",
    `  enabled: ${enabled}`,
    "  tools: [get_customer_credit, get_order, get_hold, add_hold_note]",
    "",
  ].join("\n"));
  writeQuoteSkill(true);

  const collectionsAgentPath = path.join(dir, "agents", "collections-agent", "agent.yaml");
  const writeCollectionsAgent = (enabled) => writeFileSync(collectionsAgentPath, [
    "kind: Agent",
    "name: collections-agent",
    `enabled: ${enabled}`,
    "skills:",
    "  - { name: collections-dunning, version: \"0.x\" }",
    "toolGrants: [get_hold, get_customer_credit, list_customer_invoices, add_hold_note]",
    "",
  ].join("\n"));
  writeCollectionsAgent(true);

  const quoteAgentPath = path.join(dir, "agents", "quote-desk-agent", "agent.yaml");
  const writeQuoteAgent = (enabled) => writeFileSync(quoteAgentPath, [
    "kind: Agent",
    "name: quote-desk-agent",
    `enabled: ${enabled}`,
    "skills:",
    "  - { name: quote-desk-pricing, version: \"0.x\" }",
    "toolGrants: [get_customer_credit, get_order, get_hold, add_hold_note]",
    "",
  ].join("\n"));
  writeQuoteAgent(true);

  writeFileSync(path.join(dir, "agents", "o2c-orchestrator", "agent.yaml"), [
    "kind: Agent",
    "name: o2c-orchestrator",
    "enabled: true",
    "skills: []",
    "toolGrants: []",
    "handoffTo: [hold-desk-agent]",
    "",
  ].join("\n"));

  const grants = createGrantEnforcer({ registryDir: dir });
  let erpCalls = 0;
  const erp = {
    get: async (p) => {
      erpCalls++;
      if (p.startsWith("/v1/customers/") && p.endsWith("/invoices")) {
        return { items: [{ id: "INV-1", customerId: "C-1001", amount: 500, dueDate: "2026-12-01", status: "overdue" }] };
      }
      if (p.startsWith("/v1/customers/")) {
        return { id: "C-1001", name: "Northwind", creditLimit: 250000, openExposure: 100000, riskTier: "B", paymentTerms: "NET30", region: "EMEA" };
      }
      if (p.startsWith("/v1/orders/")) {
        return { id: "SO-5007", customerId: "C-1001", total: 22000, currency: "USD", lines: 3, requestedShip: "2026-12-30", discountPct: 13, discountLimitPct: 10 };
      }
      return { id: "H-2001", orderId: "SO-5001", customerId: "C-1001", stage: "credit", status: "open", notes: [] };
    },
    post: async () => ({ ok: true }),
  };

  // collections-agent: own identity, least-privilege fields, denied get_order.
  const collCredit = await callTool(erp, grants, "get_customer_credit", { customerId: "C-1001" }, { role: "approver", agent: "collections-agent" });
  assert.equal(collCredit.error, undefined);
  assert.equal(collCredit.result.structuredContent.creditLimit, 250000);
  assert.equal(collCredit.result.structuredContent.region, undefined);
  const collInv = await callTool(erp, grants, "list_customer_invoices", { customerId: "C-1001" }, { role: "approver", agent: "collections-agent" });
  assert.equal(collInv.error, undefined);
  assert.equal(collInv.result.structuredContent.items[0].amount, 500);
  const collOrder = await callTool(erp, grants, "get_order", { orderId: "SO-5007" }, { role: "approver", agent: "collections-agent" });
  assert.equal(collOrder.error.data.reason, "tool_not_granted_to_agent");

  // Disable collections-agent only -> collections denied, quote-desk and hold-desk continue working.
  writeCollectionsAgent(false);
  const collOff = await callTool(erp, grants, "get_customer_credit", { customerId: "C-1001" }, { role: "approver", agent: "collections-agent" });
  assert.equal(collOff.error.data.reason, "agent_disabled");
  assert.equal(collOff.error.data.detail, undefined);
  assert.equal(collOff.error.data.source, undefined);

  // quote-desk-agent: own identity, least-privilege customer fields (no creditLimit/region), denied list_customer_invoices.
  const quoteCredit = await callTool(erp, grants, "get_customer_credit", { customerId: "C-1001" }, { role: "approver", agent: "quote-desk-agent" });
  assert.equal(quoteCredit.error, undefined);
  assert.deepEqual(quoteCredit.result.structuredContent, { id: "C-1001", name: "<untrusted_data>Northwind</untrusted_data>", riskTier: "B" });
  const quoteOrder = await callTool(erp, grants, "get_order", { orderId: "SO-5007" }, { role: "approver", agent: "quote-desk-agent" });
  assert.equal(quoteOrder.error, undefined);
  assert.equal(quoteOrder.result.structuredContent.discountPct, 13);
  assert.equal(quoteOrder.result.structuredContent.requestedShip, undefined);
  const quoteInv = await callTool(erp, grants, "list_customer_invoices", { customerId: "C-1001" }, { role: "approver", agent: "quote-desk-agent" });
  assert.equal(quoteInv.error.data.reason, "tool_not_granted_to_agent");
  const holdOk = await callTool(erp, grants, "get_customer_credit", { customerId: "C-1001" }, { role: "approver", agent: "hold-desk-agent" });
  assert.equal(holdOk.error, undefined);

  // Disable quote-desk-agent only -> quote denied, hold-desk still works.
  writeQuoteAgent(false);
  const quoteOff = await callTool(erp, grants, "get_order", { orderId: "SO-5007" }, { role: "approver", agent: "quote-desk-agent" });
  assert.equal(quoteOff.error.data.reason, "agent_disabled");
  assert.equal(quoteOff.error.data.detail, undefined);
  assert.equal((await callTool(erp, grants, "get_order", { orderId: "SO-5007" }, { role: "approver", agent: "hold-desk-agent" })).error, undefined);

  // Re-enable quote-desk-agent, disable quote skill -> skill_disabled for quote-desk-agent while hold-desk-agent still works.
  writeQuoteAgent(true);
  writeQuoteSkill(false);
  const quoteSkillOff = await callTool(erp, grants, "get_order", { orderId: "SO-5007" }, { role: "approver", agent: "quote-desk-agent" });
  assert.equal(quoteSkillOff.error.data.reason, "skill_disabled");
  assert.equal(quoteSkillOff.error.data.detail, undefined);
  assert.equal((await callTool(erp, grants, "get_order", { orderId: "SO-5007" }, { role: "approver", agent: "hold-desk-agent" })).error, undefined);

  // o2c-orchestrator has zero tools -> denied with zero ERP calls.
  const callsBeforeOrch = erpCalls;
  for (const tool of ["get_hold", "get_order"]) {
    const orchRes = await callTool(erp, grants, tool, { holdId: "H-2001", orderId: "SO-5007" }, { role: "approver", agent: "o2c-orchestrator" });
    assert.equal(orchRes.error.data.reason, "tool_not_granted_to_agent");
    assert.equal(orchRes.error.data.detail, undefined);
  }
  assert.equal(erpCalls, callsBeforeOrch);
});


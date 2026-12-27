// Field-level data classification and the User ∩ Agent clearance rule.
// A caller sees a field only if BOTH the person's role and the agent's own clearance reach its level.
// Everything fails closed: unknown role, unknown agent or an unlabelled field means the field is dropped.
import { readFileSync } from "node:fs";

export function loadPolicy(path = new URL("../data-classification.json", import.meta.url)) {
  const p = JSON.parse(readFileSync(path, "utf8"));
  if (p.schema_version !== 1) throw new Error("unsupported data-classification schema_version");
  return p;
}

const rank = (policy, level) => policy.levels.indexOf(level);   // -1 when unknown

function agentEntry(policy, agent) {
  const raw = policy.agents[String(agent || "")];
  if (typeof raw === "string") return { clearance: raw, fields: null };
  if (raw && typeof raw === "object" && typeof raw.clearance === "string") {
    const fields = raw.fields && typeof raw.fields === "object" && !Array.isArray(raw.fields) ? raw.fields : null;
    return { clearance: raw.clearance, fields };
  }
  return null;
}

// Effective clearance level index; -1 means "nothing", including the lowest level.
export function clearance(policy, { role, agent }) {
  const r = policy.roles[String(role || "").toLowerCase()];
  const a = agentEntry(policy, agent);
  if (!r || !a) return -1;
  return Math.min(rank(policy, r), rank(policy, a.clearance));
}

export function filter(policy, resource, value, ctx, report = { dropped: [], unclassified: [] }) {
  const level = clearance(policy, ctx);
  const a = agentEntry(policy, ctx?.agent);
  const spec = policy.resources[resource];
  if (!spec) { report.unclassified.push(`${resource}`); return { value: null, report }; }
  const walk = (res, v) => {
    if (Array.isArray(v)) return v.map((x) => walk(res, x));
    if (v === null || typeof v !== "object") return v;
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      const label = policy.resources[res][k];
      if (label === undefined) { report.unclassified.push(`${res}.${k}`); continue; }
      if (a?.fields) {
        const allowed = Array.isArray(a.fields[res]) ? a.fields[res] : [];
        if (!allowed.includes(k)) { report.dropped.push(`${res}.${k}`); continue; }
      }
      if (Array.isArray(label)) { out[k] = walk(label[0], val); continue; }   // nested resource, labelled by its own fields
      if (rank(policy, label) < 0) { report.unclassified.push(`${res}.${k}`); continue; }
      if (rank(policy, label) > level) { report.dropped.push(`${res}.${k}`); continue; }
      out[k] = val;
    }
    return out;
  };
  return { value: walk(resource, value), report };
}

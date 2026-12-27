// Live, fail-closed tool grant enforcement for the MCP server (zero dependencies).
// Reads either a registry directory (GRANT_REGISTRY_DIR: stages.yaml, skills/*/skill.yaml,
// optional agents/*/agent.yaml) or a JSON policy file (GRANTS_FILE). Reloads automatically
// when any watched file changes so removing a tool grant or setting enabled: false takes
// effect on the very next request without restarting the process.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\" && quote === "\"") { i++; continue; }
      if (ch === quote) quote = null;
    } else if (ch === "\"" || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquote(val) {
  const s = String(val ?? "").trim();
  if ((s.startsWith("\"") && s.endsWith("\"")) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function parseBool(val, fallback) {
  const s = unquote(val).toLowerCase();
  if (s === "true") return true;
  if (s === "false") return false;
  return fallback;
}

function splitTopLevel(str, sep = ",") {
  const parts = [];
  let cur = "";
  let quote = null;
  let depth = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      cur += ch;
      if (ch === "\\" && quote === "\"") {
        if (i + 1 < str.length) cur += str[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "\"" || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === "{" || ch === "[") { depth++; cur += ch; continue; }
    if (ch === "}" || ch === "]") { depth = Math.max(0, depth - 1); cur += ch; continue; }
    if (ch === sep && depth === 0) {
      if (cur.trim()) parts.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function parseFlowMap(raw) {
  const inner = raw.trim().replace(/^\{/, "").replace(/\}$/, "");
  const out = {};
  for (const part of splitTopLevel(inner, ",")) {
    const idx = part.indexOf(":");
    if (idx === -1) continue;
    const k = unquote(part.slice(0, idx));
    const v = part.slice(idx + 1).trim();
    if (v === "true" || v === "false") out[k] = v === "true";
    else out[k] = unquote(v);
  }
  return out;
}

function parseFlowList(raw) {
  const s = raw.trim();
  if (!s.startsWith("[") || !s.endsWith("]")) return null;
  const inner = s.slice(1, -1).trim();
  if (!inner) return [];
  return splitTopLevel(inner, ",").map((item) => unquote(item));
}

function parseKeyVal(text) {
  const idx = text.indexOf(":");
  if (idx === -1) return null;
  return [unquote(text.slice(0, idx)), text.slice(idx + 1).trim()];
}

function lineIndent(line) {
  let n = 0;
  while (n < line.length && line[n] === " ") n++;
  return n;
}

export function parseStagesYaml(text) {
  const stages = new Map();
  let inStages = false;
  let stagesIndent = -1;
  let current = null;
  const commit = () => {
    if (current?.name) {
      stages.set(current.name, { enabled: current.enabled !== false, skill: current.skill || null });
    }
    current = null;
  };
  for (const rawLine of text.split(/\r?\n/)) {
    const cleaned = stripComment(rawLine).replace(/\s+$/, "");
    if (!cleaned.trim()) continue;
    const indent = lineIndent(cleaned);
    const trimmed = cleaned.trim();
    if (!inStages) {
      if (/^stages\s*:/.test(trimmed)) {
        inStages = true;
        stagesIndent = indent;
      }
      continue;
    }
    if (indent <= stagesIndent && !trimmed.startsWith("-")) {
      commit();
      inStages = false;
      continue;
    }
    if (trimmed.startsWith("-")) {
      commit();
      const rest = trimmed.slice(1).trim();
      if (rest.startsWith("{") && rest.endsWith("}")) {
        const obj = parseFlowMap(rest);
        if (obj.name) stages.set(String(obj.name), { enabled: obj.enabled !== false, skill: obj.skill || null });
      } else {
        current = {};
        const kv = parseKeyVal(rest);
        if (kv) current[kv[0]] = kv[0] === "enabled" ? parseBool(kv[1], true) : unquote(kv[1]);
      }
      continue;
    }
    if (current) {
      const kv = parseKeyVal(trimmed);
      if (kv) current[kv[0]] = kv[0] === "enabled" ? parseBool(kv[1], true) : unquote(kv[1]);
    }
  }
  commit();
  return stages;
}

export function parseSkillYaml(text) {
  let section = null;
  let sectionIndent = -1;
  let name = null;
  let stage = null;
  let enabled = true;
  let tools = [];
  let inTools = false;
  let toolsIndent = -1;
  for (const rawLine of text.split(/\r?\n/)) {
    const cleaned = stripComment(rawLine).replace(/\s+$/, "");
    if (!cleaned.trim()) continue;
    const indent = lineIndent(cleaned);
    const trimmed = cleaned.trim();
    if (indent === 0) {
      inTools = false;
      if (trimmed.startsWith("metadata:")) { section = "metadata"; sectionIndent = 0; continue; }
      if (trimmed.startsWith("spec:")) { section = "spec"; sectionIndent = 0; continue; }
      section = null;
      continue;
    }
    if (section === "metadata" && indent > sectionIndent) {
      const kv = parseKeyVal(trimmed);
      if (kv && kv[0] === "name") name = unquote(kv[1]);
      continue;
    }
    if (section === "spec" && indent > sectionIndent) {
      if (inTools) {
        if (indent > toolsIndent && trimmed.startsWith("-")) {
          const item = unquote(trimmed.slice(1));
          if (item) tools.push(item);
          continue;
        }
        if (indent <= toolsIndent && !trimmed.startsWith("-")) {
          inTools = false;
        } else {
          continue;
        }
      }
      const kv = parseKeyVal(trimmed);
      if (!kv) continue;
      if (kv[0] === "stage") {
        stage = unquote(kv[1]);
      } else if (kv[0] === "enabled") {
        enabled = parseBool(kv[1], true);
      } else if (kv[0] === "tools") {
        const flow = parseFlowList(kv[1]);
        if (flow !== null) {
          tools = flow;
          inTools = false;
        } else {
          tools = [];
          inTools = true;
          toolsIndent = indent;
        }
      }
    }
  }
  if (!name) throw new Error("skill.yaml missing metadata.name");
  return { name, stage, enabled, tools };
}

export function parseAgentYaml(text) {
  let name = null;
  let stage = null;
  let enabled = true;
  let skills = [];
  let toolGrants = [];
  let listMode = null;
  let listIndent = -1;
  let listItemIndent = -1;
  for (const rawLine of text.split(/\r?\n/)) {
    const cleaned = stripComment(rawLine).replace(/\s+$/, "");
    if (!cleaned.trim()) continue;
    const indent = lineIndent(cleaned);
    const trimmed = cleaned.trim();
    if (indent === 0) {
      listMode = null;
      listItemIndent = -1;
      const kv = parseKeyVal(trimmed);
      if (!kv) continue;
      const [k, v] = kv;
      if (k === "name") name = unquote(v);
      else if (k === "stage") stage = v ? unquote(v) : null;
      else if (k === "enabled") enabled = parseBool(v, true);
      else if (k === "skills") {
        const flow = parseFlowList(v);
        if (flow !== null) {
          skills = flow.map((s) => String(s)).filter(Boolean);
        } else {
          skills = [];
          listMode = "skills";
          listIndent = indent;
        }
      } else if (k === "toolGrants") {
        const flow = parseFlowList(v);
        if (flow !== null) {
          toolGrants = flow.map((s) => String(s)).filter(Boolean);
        } else {
          toolGrants = [];
          listMode = "toolGrants";
          listIndent = indent;
        }
      }
      continue;
    }
    if (listMode === "toolGrants" && indent > listIndent && trimmed.startsWith("-")) {
      const item = unquote(trimmed.slice(1));
      if (item) toolGrants.push(item);
      continue;
    }
    if (listMode === "skills" && indent > listIndent) {
      if (trimmed.startsWith("-")) {
        listItemIndent = indent;
        const rest = trimmed.slice(1).trim();
        if (rest.startsWith("{") && rest.endsWith("}")) {
          const obj = parseFlowMap(rest);
          if (obj.name) skills.push(String(obj.name));
        } else if (rest.includes(":")) {
          const kv = parseKeyVal(rest);
          if (kv && kv[0] === "name" && kv[1]) skills.push(unquote(kv[1]));
        } else if (rest) {
          skills.push(unquote(rest));
        }
      } else if (listItemIndent >= 0 && indent > listItemIndent) {
        const kv = parseKeyVal(trimmed);
        if (kv && kv[0] === "name" && kv[1]) skills.push(unquote(kv[1]));
      }
    }
  }
  if (!name) throw new Error("agent.yaml missing name");
  return { name, stage, enabled, skills, toolGrants };
}

function listRegistryFiles(registryDir) {
  const files = [path.join(registryDir, "stages.yaml")];
  const skillsDir = path.join(registryDir, "skills");
  if (existsSync(skillsDir)) {
    for (const entry of readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      const p = path.join(skillsDir, entry.name, "skill.yaml");
      if (existsSync(p)) files.push(p);
    }
  }
  const agentsDir = path.join(registryDir, "agents");
  if (existsSync(agentsDir)) {
    for (const entry of readdirSync(agentsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      const p = path.join(agentsDir, entry.name, "agent.yaml");
      if (existsSync(p)) files.push(p);
    }
  }
  return files;
}

function loadFromRegistry(registryDir) {
  const stages = parseStagesYaml(readFileSync(path.join(registryDir, "stages.yaml"), "utf8"));
  const skills = new Map();
  const agents = new Map();
  const skillsDir = path.join(registryDir, "skills");
  if (existsSync(skillsDir)) {
    for (const entry of readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      const p = path.join(skillsDir, entry.name, "skill.yaml");
      if (!existsSync(p)) continue;
      const sk = parseSkillYaml(readFileSync(p, "utf8"));
      skills.set(sk.name, { stage: sk.stage, enabled: sk.enabled, tools: sk.tools });
    }
  }
  const agentsDir = path.join(registryDir, "agents");
  if (existsSync(agentsDir)) {
    for (const entry of readdirSync(agentsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      const p = path.join(agentsDir, entry.name, "agent.yaml");
      if (!existsSync(p)) continue;
      const ag = parseAgentYaml(readFileSync(p, "utf8"));
      agents.set(ag.name, { enabled: ag.enabled, stage: ag.stage, skills: ag.skills, toolGrants: ag.toolGrants });
    }
  }
  return { stages, skills, agents };
}

function strictEnabled(value, label) {
  if (value === undefined) return true;
  if (typeof value === "boolean") return value;
  throw new Error(`${label}.enabled must be a boolean, got ${typeof value}`);
}

function loadFromJsonFile(grantsFile) {
  const raw = JSON.parse(readFileSync(grantsFile, "utf8"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("grants file must be a JSON object");
  const stages = new Map();
  for (const [k, v] of Object.entries(raw.stages || {})) {
    stages.set(k, { enabled: strictEnabled(v?.enabled, `stages.${k}`), skill: v?.skill || null });
  }
  const skills = new Map();
  for (const [k, v] of Object.entries(raw.skills || {})) {
    skills.set(k, {
      stage: v?.stage || null,
      enabled: strictEnabled(v?.enabled, `skills.${k}`),
      tools: Array.isArray(v?.tools) ? v.tools.map(String) : [],
    });
  }
  const agents = new Map();
  for (const [k, v] of Object.entries(raw.agents || {})) {
    agents.set(k, {
      enabled: strictEnabled(v?.enabled, `agents.${k}`),
      stage: v?.stage || null,
      skills: Array.isArray(v?.skills) ? v.skills.map((s) => (typeof s === "string" ? s : String(s?.name || ""))).filter(Boolean) : [],
      toolGrants: Array.isArray(v?.toolGrants) ? v.toolGrants.map(String) : [],
    });
  }
  return { stages, skills, agents };
}

export function createGrantEnforcer({ registryDir, grantsFile, allowDisabled = false } = {}) {
  const regDir = registryDir ? String(registryDir).trim() : "";
  const filePath = grantsFile ? String(grantsFile).trim() : "";
  if (!regDir && !filePath) {
    if (allowDisabled) {
      return { enabled: false, source: null, check: () => ({ allowed: true }) };
    }
    return {
      enabled: true,
      source: "unconfigured",
      check: () => ({ allowed: false, reason: "policy_not_configured", detail: "GRANTS_FILE or GRANT_REGISTRY_DIR must be set", source: "unconfigured" }),
    };
  }
  const source = regDir ? `registry:${regDir}` : `file:${filePath}`;
  let cachedFingerprint = null;
  let policy = null;
  let loadError = null;

  function computeFingerprint() {
    const files = regDir ? listRegistryFiles(regDir) : [filePath];
    return files.map((f) => {
      try {
        const st = statSync(f);
        return `${f}:${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
      } catch {
        return `${f}:missing`;
      }
    }).join("|");
  }

  function reloadIfChanged() {
    let fp;
    try {
      fp = computeFingerprint();
    } catch (e) {
      policy = null;
      loadError = e.message;
      cachedFingerprint = null;
      return;
    }
    if (fp === cachedFingerprint && (policy || loadError)) return;
    cachedFingerprint = fp;
    try {
      policy = regDir ? loadFromRegistry(regDir) : loadFromJsonFile(filePath);
      loadError = null;
    } catch (e) {
      policy = null;
      loadError = e.message;
    }
  }

  function check(toolName, ctx = {}) {
    reloadIfChanged();
    if (loadError || !policy) {
      return { allowed: false, reason: "policy_load_error", detail: loadError || "policy unavailable", source };
    }
    const agent = ctx?.agent ? String(ctx.agent).trim() : "";
    const skill = ctx?.skill ? String(ctx.skill).trim() : "";
    if (!agent) return { allowed: false, reason: "missing_identity", source };

    if (policy.skills.has(agent)) {
      const sk = policy.skills.get(agent);
      if (sk.enabled === false) {
        return { allowed: false, reason: "skill_disabled", detail: agent, source };
      }
      if (sk.stage && policy.stages.has(sk.stage) && policy.stages.get(sk.stage).enabled === false) {
        return { allowed: false, reason: "stage_disabled", detail: sk.stage, source };
      }
      if (!sk.tools.includes(toolName)) {
        return { allowed: false, reason: "tool_not_granted", detail: agent, source };
      }
      if (policy.agents.size > 0) {
        const owners = [];
        for (const [agName, ag] of policy.agents.entries()) {
          if (ag.skills.includes(agent)) owners.push({ name: agName, ag });
        }
        if (owners.length === 0) {
          return { allowed: false, reason: "no_owning_agent", detail: agent, source };
        }
        const enabledOwners = owners.filter(({ ag }) =>
          ag.enabled !== false &&
          !(ag.stage && policy.stages.has(ag.stage) && policy.stages.get(ag.stage).enabled === false)
        );
        if (enabledOwners.length === 0) {
          return {
            allowed: false,
            reason: "agent_disabled",
            detail: owners.map((o) => o.name).sort().join(","),
            source,
          };
        }
        const grantingOwners = enabledOwners.filter(({ ag }) => ag.toolGrants.includes(toolName));
        if (grantingOwners.length === 0) {
          return {
            allowed: false,
            reason: "tool_not_granted_to_agent",
            detail: enabledOwners.map((o) => o.name).sort().join(","),
            source,
          };
        }
      }
      return { allowed: true, source };
    }

    if (policy.agents.has(agent)) {
      const ag = policy.agents.get(agent);
      if (ag.enabled === false) {
        return { allowed: false, reason: "agent_disabled", detail: agent, source };
      }
      if (ag.stage && policy.stages.has(ag.stage) && policy.stages.get(ag.stage).enabled === false) {
        return { allowed: false, reason: "stage_disabled", detail: ag.stage, source };
      }
      if (!ag.toolGrants.includes(toolName)) {
        return { allowed: false, reason: "tool_not_granted_to_agent", detail: agent, source };
      }
      if (skill) {
        if (!ag.skills.includes(skill)) {
          return { allowed: false, reason: "skill_not_in_agent", detail: skill, source };
        }
        const sk = policy.skills.get(skill);
        if (!sk) return { allowed: false, reason: "unknown_skill", detail: skill, source };
        if (sk.enabled === false) {
          return { allowed: false, reason: "skill_disabled", detail: skill, source };
        }
        if (sk.stage && policy.stages.has(sk.stage) && policy.stages.get(sk.stage).enabled === false) {
          return { allowed: false, reason: "stage_disabled", detail: sk.stage, source };
        }
        if (!sk.tools.includes(toolName)) {
          return { allowed: false, reason: "tool_not_granted_to_skill", detail: skill, source };
        }
        return { allowed: true, source };
      }
      let disabledSkill = null;
      let disabledStage = null;
      for (const skillName of ag.skills) {
        const sk = policy.skills.get(skillName);
        if (!sk) continue;
        const skillOff = sk.enabled === false;
        const stageOff = sk.stage && policy.stages.has(sk.stage) && policy.stages.get(sk.stage).enabled === false;
        if (sk.tools.includes(toolName)) {
          if (skillOff) { disabledSkill = skillName; continue; }
          if (stageOff) { disabledStage = sk.stage; continue; }
          return { allowed: true, source };
        }
      }
      if (disabledSkill) {
        return { allowed: false, reason: "skill_disabled", detail: disabledSkill, source };
      }
      if (disabledStage) {
        return { allowed: false, reason: "stage_disabled", detail: disabledStage, source };
      }
      return { allowed: false, reason: "tool_not_granted_by_enabled_skill", detail: agent, source };
    }

    return { allowed: false, reason: "unknown_caller", detail: agent, source };
  }

  return { enabled: true, source, check };
}

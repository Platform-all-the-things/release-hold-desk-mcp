// Tool catalogue. The agent can read ERP data and add notes. There is deliberately no
// release tool: releasing a hold is the backend's job after a person approves.
const ID_RE = /^[A-Za-z0-9-]{1,32}$/;
const id = (description) => ({ type: "string", description, pattern: "^[A-Za-z0-9-]{1,32}$", _regex: ID_RE });

export const tools = [
  { name: "list_open_holds", resource: "hold", description: "List open order holds, optionally for one stage.",
    inputSchema: { type: "object", properties: { stage: { type: "string", enum: ["credit", "pricing"] } }, additionalProperties: false },
    run: (a, erp) => erp.get(`/v1/holds?status=open${a.stage ? `&stage=${encodeURIComponent(a.stage)}` : ""}`) },
  { name: "get_hold", resource: "hold", description: "Get one hold with its notes.",
    inputSchema: { type: "object", required: ["holdId"], properties: { holdId: id("Hold id, e.g. H-2001") }, additionalProperties: false },
    run: (a, erp) => erp.get(`/v1/holds/${a.holdId}`) },
  { name: "get_customer_credit", resource: "customer", description: "Credit limit, open exposure, risk tier and overdue totals for a customer.",
    inputSchema: { type: "object", required: ["customerId"], properties: { customerId: id("Customer id, e.g. C-1001") }, additionalProperties: false },
    run: (a, erp) => erp.get(`/v1/customers/${a.customerId}`) },
  { name: "list_customer_invoices", resource: "invoice", description: "Invoices for a customer.",
    inputSchema: { type: "object", required: ["customerId"], properties: { customerId: id("Customer id") }, additionalProperties: false },
    run: (a, erp) => erp.get(`/v1/customers/${a.customerId}/invoices`) },
  { name: "get_order", resource: "order", description: "Get a sales order.",
    inputSchema: { type: "object", required: ["orderId"], properties: { orderId: id("Order id, e.g. SO-5001") }, additionalProperties: false },
    run: (a, erp) => erp.get(`/v1/orders/${a.orderId}`) },
  { name: "add_hold_note", resource: "note", description: "Add a note to a hold (for example the agent's recommendation). Does not change the hold's status.",
    inputSchema: { type: "object", required: ["holdId", "text"], properties: { holdId: id("Hold id"), text: { type: "string", maxLength: 2000 } }, additionalProperties: false },
    run: (a, erp, ctx) => erp.post(`/v1/holds/${a.holdId}/notes`, { author: ctx?.agent || "hold-desk-agent", text: a.text }) },
];

export function validate(tool, args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return "arguments must be an object";
  const s = tool.inputSchema;
  for (const r of s.required || []) if (!Object.hasOwn(args, r) || args[r] === undefined) return `missing argument: ${r}`;
  for (const [k, v] of Object.entries(args)) {
    const p = Object.hasOwn(s.properties, k) ? s.properties[k] : undefined;
    if (!p) return `unknown argument: ${k}`;
    if (typeof v !== "string") return `argument ${k} must be a string`;
    if (p._regex && !p._regex.test(v)) return `argument ${k} has an invalid format`;
    if (p.enum && !p.enum.includes(v)) return `argument ${k} must be one of ${p.enum.join(", ")}`;
    if (p.maxLength && v.length > p.maxLength) return `argument ${k} is too long`;
  }
  return null;
}

// Summarize spans recorded by the local capture transport (or any saved envelope JSONL).
// Usage: node scripts/inspect-capture.mjs [artifacts/captured-envelopes.jsonl]
import { readFileSync } from "node:fs";

const file = process.argv[2] ?? "artifacts/captured-envelopes.jsonl";
const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
const spans = [];
const logs = [];
for (const line of lines) {
  const env = JSON.parse(line);
  for (const item of env.items) {
    const type = item.header?.type;
    const p = item.payload;
    if (type === "span") spans.push(...(p.items ?? []));
    else if (type === "transaction") {
      spans.push({ ...(p.contexts?.trace ?? {}), description: p.transaction, is_segment: true });
      for (const s of p.spans ?? []) spans.push(s);
    } else if (type === "log") logs.push(...(p.items ?? []));
  }
}

const attr = (s, k) => {
  const a = s.attributes?.[k];
  return a && typeof a === "object" && "value" in a ? a.value : a;
};

console.log(`envelopes=${lines.length} spans=${spans.length} logs=${logs.length}`);
const byTrace = new Map();
for (const s of spans) {
  if (!byTrace.has(s.trace_id)) byTrace.set(s.trace_id, []);
  byTrace.get(s.trace_id).push(s);
}
for (const [trace, list] of byTrace) {
  list.sort((a, b) => (a.start_timestamp ?? 0) - (b.start_timestamp ?? 0));
  const root = list.find((s) => s.is_segment) ?? list[0];
  console.log(`\ntrace ${trace}  mode=${attr(root, "authz.mode")}  scenario=${attr(root, "scenario.name")}  conversation=${attr(root, "gen_ai.conversation.id")}`);
  for (const s of list) {
    const ms = s.end_timestamp && s.start_timestamp ? ((s.end_timestamp - s.start_timestamp) * 1000).toFixed(1) : "?";
    const child = s.is_segment ? "" : "  └─ ";
    const extras = [];
    for (const k of ["gen_ai.usage.input_tokens", "gen_ai.usage.output_tokens", "authz.decision", "authz.reason", "authz.epoch_at_queue", "authz.epoch_at_execution", "authz.silent_authorization_failure", "authz.final_answer_misreported_denial"]) {
      const v = attr(s, k);
      if (v !== undefined) extras.push(`${k.replace("gen_ai.usage.", "").replace("authz.", "")}=${v}`);
    }
    console.log(`${child}${attr(s, "sentry.op") ?? "?"} | ${s.name ?? s.description} | ${ms} ms | status=${s.status ?? "ok"} ${extras.join(" ")}`);
  }
}
for (const l of logs) console.log(`log[${l.level}] ${l.body}`);

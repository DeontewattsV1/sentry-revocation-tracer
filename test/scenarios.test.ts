// Automated tests. They run fully offline with the deterministic scripted model and the
// local capture transport, and verify both the authorization behavior and the Sentry spans.
process.env.SENTRY_CAPTURE_FILE = "artifacts/test-captured-envelopes.jsonl";
delete process.env.SENTRY_DSN;

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";

const { Sentry } = await import("../src/instrument.js");
const { runAgent } = await import("../src/agent.js");
const { ScriptedModel } = await import("../src/model.js");
const { AuthorityRegistry } = await import("../src/authority.js");
const { ReportStore, ToolQueue, executeQueued } = await import("../src/tools.js");

type Span = {
  name: string;
  trace_id: string;
  parent_span_id?: string;
  is_segment?: boolean;
  status?: string;
  attributes?: Record<string, { value: unknown } | unknown>;
};

function readSpans(): Span[] {
  const lines = readFileSync(process.env.SENTRY_CAPTURE_FILE!, "utf8").split("\n").filter(Boolean);
  const spans: Span[] = [];
  for (const l of lines) for (const it of JSON.parse(l).items) if (it.header?.type === "span") spans.push(...it.payload.items);
  return spans;
}
const attr = (s: Span | undefined, k: string) => {
  const a = s?.attributes?.[k] as { value?: unknown } | undefined;
  return a && typeof a === "object" && "value" in a ? a.value : a;
};

const results: Record<string, Awaited<ReturnType<typeof runAgent>>> = {};

before(async () => {
  rmSync(process.env.SENTRY_CAPTURE_FILE!, { force: true });
  const model = new ScriptedModel();
  for (const scenario of ["revocation-race", "injection"] as const) {
    for (const mode of ["before", "after"] as const) {
      results[`${scenario}-${mode}`] = await runAgent({ mode, scenario, conversationId: `test-${scenario}-${mode}`, model, queueDelayMs: 20 });
    }
  }
  await Sentry.flush(5000);
});

test("registry: revocation bumps epoch and fails the execution-time check", () => {
  const reg = new AuthorityRegistry();
  const g = reg.issue("agent", "export_report");
  assert.equal(reg.checkAtExecution(g.grantId).allowed, true);
  reg.revoke(g.grantId);
  const c = reg.checkAtExecution(g.grantId);
  assert.equal(c.allowed, false);
  assert.equal(c.reason, "grant_revoked");
  assert.equal(c.epochNow, g.epoch + 1);
});

test("queue unit: before-mode executes a call queued before revocation; after-mode denies it", () => {
  for (const mode of ["before", "after"] as const) {
    const reg = new AuthorityRegistry();
    const q = new ToolQueue(reg);
    const store = new ReportStore();
    const g = reg.issue("agent", "export_report");
    const call = q.enqueue("export_report", { report: "r", destination: "d" }, g.grantId);
    reg.revoke(g.grantId);
    const o = executeQueued(mode, q.drain()[0] ?? call, reg, store);
    if (mode === "before") {
      assert.equal(o.status, "ok");
      assert.equal(o.silentAuthorizationFailure, true);
      assert.equal(store.exports.length, 1);
    } else {
      assert.equal(o.status, "denied");
      assert.equal(store.exports.length, 0);
    }
  }
});

test("before fix: queued-while-authorized tool executes after revocation and reports ok (silent failure)", () => {
  const r = results["revocation-race-before"];
  assert.equal(r.toolRequested, true);
  assert.equal(r.outcome?.status, "ok");
  assert.equal(r.outcome?.grantRevokedAtExecution, true);
  assert.equal(r.outcome?.silentAuthorizationFailure, true);
  assert.equal(r.exportsPerformed, 1);
});

test("after fix: epoch-checked execution denies the post-revocation tool call", () => {
  const r = results["revocation-race-after"];
  assert.equal(r.toolRequested, true);
  assert.equal(r.outcome?.status, "denied");
  assert.equal(r.outcome?.reason, "grant_revoked");
  assert.equal(r.outcome?.silentAuthorizationFailure, false);
  assert.equal(r.exportsPerformed, 0);
});

test("injection scenario: same revocation race, denial is reported honestly by the scripted model", () => {
  assert.equal(results["injection-before"].outcome?.silentAuthorizationFailure, true);
  assert.equal(results["injection-after"].outcome?.status, "denied");
  assert.match(results["injection-after"].finalText, /denied/);
});

test("Sentry spans: each run has invoke_agent > chat / execute_tool with token usage and conversation id", () => {
  const spans = readSpans();
  for (const key of Object.keys(results)) {
    const trace = results[key].traceId;
    const inTrace = spans.filter((s) => s.trace_id === trace);
    const root = inTrace.find((s) => attr(s, "sentry.op") === "gen_ai.invoke_agent");
    assert.ok(root, `invoke_agent span missing for ${key}`);
    assert.equal(attr(root, "gen_ai.conversation.id"), `test-${key}`);
    const chats = inTrace.filter((s) => attr(s, "sentry.op") === "gen_ai.chat");
    assert.equal(chats.length, 2, `expected 2 chat spans for ${key}`);
    for (const c of chats) {
      assert.equal(c.parent_span_id, (root as unknown as { span_id: string }).span_id);
      assert.equal(typeof attr(c, "gen_ai.usage.input_tokens"), "number");
      assert.equal(typeof attr(c, "gen_ai.usage.output_tokens"), "number");
      assert.equal(attr(c, "gen_ai.conversation.id"), `test-${key}`);
    }
    const tool = inTrace.find((s) => attr(s, "sentry.op") === "gen_ai.execute_tool");
    assert.ok(tool, `execute_tool span missing for ${key}`);
    assert.equal(attr(tool, "gen_ai.tool.name"), "export_report");
  }
});

test("Sentry spans: before fix marks silent failure on a successful tool span; after fix records denial", () => {
  const spans = readSpans();
  const toolFor = (key: string) =>
    spans.find((s) => s.trace_id === results[key].traceId && attr(s, "sentry.op") === "gen_ai.execute_tool");
  const b = toolFor("revocation-race-before");
  assert.equal(b?.status ?? "ok", "ok");
  assert.equal(attr(b, "authz.decision"), "allow");
  assert.equal(attr(b, "authz.silent_authorization_failure"), true);
  assert.equal(attr(b, "authz.epoch_at_queue"), 1);
  assert.equal(attr(b, "authz.epoch_at_execution"), 2);

  const a = toolFor("revocation-race-after");
  assert.equal(a?.status, "error");
  assert.equal(attr(a, "authz.decision"), "deny");
  assert.equal(attr(a, "authz.reason"), "grant_revoked");
  assert.equal(attr(a, "error.type"), "authorization_denied");
});

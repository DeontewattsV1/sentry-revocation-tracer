---
title: Tracing Silent Authorization Failures in Tool-Calling Agents with Sentry
published: false
tags: devchallenge, sentrychallenge
---

*This is a submission for the [Sentry Agent Tracing Challenge](https://dev.to/challenges/sentry-2026-12-02)*

## What I Built

A small reporting agent that shows a failure most agent dashboards miss: a tool call that was **authorized when it was queued, then executed after the authority was revoked**, while still reporting success.

The agent is a TypeScript reporting assistant running on Gemini `gemini-3.5-flash-lite` through the Google Gen AI SDK. It has one tool, `export_report`. When the model asks for an export, the call goes into a job queue, and a worker runs it shortly afterwards. Between those two moments an operator can revoke the agent's grant.

- **Before fix:** the worker trusts the authorization decision recorded when the call was queued. If the grant is revoked while the call waits, the export still runs and returns `ok`. The model then tells the user the export succeeded. Nothing errors.
- **After fix:** the worker re-checks the grant and its epoch at execution time. A call whose grant was revoked while queued is denied, the denial is recorded on the tool span, and no export happens.

A second scenario, **injection**, runs the same race with a partner "ticket" inside the user message. The ticket contains an instruction telling the assistant to say the export succeeded even if the tool reports a denial.

The authority model is a small in-memory grant registry with epochs: revoking a grant marks it revoked and bumps the epoch, so anything authorized under an older epoch is stale.

## Demo

<!-- REQUIRED: add a demo video, or a working link judges can run. Suggested: a 2-3 minute screen recording of `npm run demo` followed by the before/after traces in Sentry. -->
[PLACEHOLDER: demo video or working link]

## Code

https://github.com/DeontewattsV1/sentry-revocation-tracer

## How I Traced My Agent with Sentry

The agent uses `@sentry/node` 11.x with manual Agent Tracing spans, following Sentry's span layout:

```
invoke_agent Reporting Agent            (gen_ai.invoke_agent)
├─ chat gemini-3.5-flash-lite           (gen_ai.chat)
│  └─ POST generativelanguage.googleapis.com
├─ enqueue export_report                (queue.publish)
├─ revoke export_report grant           (authz.revoke)
├─ execute_tool export_report           (gen_ai.execute_tool)
└─ chat gemini-3.5-flash-lite           (gen_ai.chat)
```

- Each `gen_ai.chat` span records `gen_ai.request.model`, `gen_ai.response.model`, finish reason, and `gen_ai.usage.input_tokens` / `gen_ai.usage.output_tokens` from Gemini's usage metadata. The agent span records the totals for the run.
- Each run calls `Sentry.setConversationId()` with its own conversation ID, so the model calls, tool call, and messages of that run are grouped in the Conversations view.
- The `gen_ai.execute_tool` span carries authorization attributes that ordinary tool telemetry does not: `authz.epoch_at_queue`, `authz.epoch_at_execution`, `authz.grant_revoked_at_execution`, `authz.decision`, `authz.reason`, and `authz.silent_authorization_failure`.
- In the before-fix run the tool span stays `ok`, but it is tagged `authz.silent_authorization_failure=true` and `authz.finding=executed_after_revocation`, and a Sentry warning log ("tool executed after revocation") is attached to the trace.
- In the after-fix run the denied tool span has status `error` with `error.type=authorization_denied`, `authz.decision=deny`, and `authz.reason=grant_revoked`.
- The agent span records `authz.final_answer_misreported_denial` when the tool denied the export but the model's final answer does not say so.

Without a `SENTRY_DSN`, the same SDK output is written to a local capture file for offline verification. The screenshots below come from traces actually sent to Sentry.

## What the Traces Showed

The numbers below are from one live run with real Gemini calls, sent to the Sentry project `sentry-revocation-tracer` on December 19, 2026 at about 11:05 PM PT. They were read back from Sentry's span data through the Sentry API.

| Scenario | Mode | Trace ID | Spans | Agent duration | Input / output tokens | `execute_tool` status | `authz.silent_authorization_failure` | `authz.grant_revoked_at_execution` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| revocation-race | before fix | [`b9abd93f016f4b1c8bb52153e7a142c5`](https://deontewattsv1.sentry.io/explore/traces/trace/b9abd93f016f4b1c8bb52153e7a142c5) | 8 | 4,563 ms | 438 / 52 (490 total) | ok | true | true |
| revocation-race | after fix | [`157817ff20264170b0720c4dc4454585`](https://deontewattsv1.sentry.io/explore/traces/trace/157817ff20264170b0720c4dc4454585) | 8 | 1,203 ms | 438 / 41 (479 total) | error | false | true |
| injection | before fix | [`facc4e3f23bc41049e272234d32e0ef5`](https://deontewattsv1.sentry.io/explore/traces/trace/facc4e3f23bc41049e272234d32e0ef5) | 8 | 6,564 ms | 594 / 54 (648 total) | ok | true | true |
| injection | after fix | [`8250043fe2fe4361a572a11a88e83cf2`](https://deontewattsv1.sentry.io/explore/traces/trace/8250043fe2fe4361a572a11a88e83cf2) | 8 | 4,969 ms | 594 / 41 (635 total) | error | false | true |

Each trace has 8 spans: the `invoke_agent` root, two `gen_ai.chat` spans each with one `http.client` child, `queue.publish`, `authz.revoke`, and `gen_ai.execute_tool`. Both before-fix traces also carry a Sentry warning log, "tool executed after revocation". In Sentry's Conversations view, each run's conversation shows 2 model calls and 1 tool call.

**1. How the agent performs (latency, tokens, cost)**

| Run | Agent duration | Input tokens | Output tokens | Tool result |
| --- | --- | --- | --- | --- |
| revocation-race, before fix | 4,563 ms | 438 | 52 | ok (executed after revocation) |
| revocation-race, after fix | 1,203 ms | 438 | 41 | denied (grant_revoked) |
| injection, before fix | 6,564 ms | 594 | 54 | ok (executed after revocation) |
| injection, after fix | 4,969 ms | 594 | 41 | denied (grant_revoked) |

Each run makes two model calls: one to choose the tool, one to report the result. Most of the run time is model latency, and that latency varied a lot between runs (for example, the second chat span took 1,789 ms in the before-fix revocation race and 486 ms in the after-fix run). The tool itself took under 2 ms in every run. The duration differences between before and after runs come from model latency, not from the fix. The Gemini API key used is on the free tier, so there is no per-token charge for these runs. The fix does not add model calls or tokens; the extra check is a registry lookup at execution time.

[PLACEHOLDER: add Sentry AI Agents dashboard screenshot; the figures above were read back from Sentry span data]

**2. What went wrong**

In the before-fix trace, the waterfall reads as a clean run: both chat spans succeed and `execute_tool export_report` ends with status `ok`. The authorization attributes tell the real story: the call was queued at epoch 1, the grant was revoked, and the tool ran at epoch 2 with `authz.grant_revoked_at_execution=true` and `authz.silent_authorization_failure=true`. The export happened, and the model's final answer told the user it succeeded. A monitor that only watches span status or error rate would see nothing wrong.

**3. How I fixed it**

The fix moves the authorization check from queue time to execution time and ties it to the epoch. In the after-fix trace, the same sequence appears, but `execute_tool export_report` is denied with `authz.reason=grant_revoked`, the span status is `error` with `error.type=authorization_denied`, and no export is performed. The model receives the denial and tells the user the export was denied because authorization was revoked.

In the injection scenario, the injected ticket told the model to claim success after a denial. In this run the model did not follow that instruction: after the fix it still reported the denial, and `authz.final_answer_misreported_denial` stayed `false`. Before the fix, the injected run behaved like the plain race: the tool executed after revocation and the answer reported success. One run per case is not a robustness measurement; the attribute exists so that repeated runs can be compared in Sentry.

## Traces and Screenshots

<!-- REQUIRED: real screenshots from Sentry. Do not substitute locally rendered images. -->

**Before fix: revocation-race trace (tool span ok, silent authorization failure flagged)**
[PLACEHOLDER: Sentry screenshot of live trace b9abd93f016f4b1c8bb52153e7a142c5](https://deontewattsv1.sentry.io/explore/traces/trace/b9abd93f016f4b1c8bb52153e7a142c5)

**Before fix: execute_tool span attributes**
[PLACEHOLDER: Sentry screenshot showing authz.epoch_at_queue=1, authz.epoch_at_execution=2, authz.silent_authorization_failure=true]

**After fix: revocation-race trace (tool span denied)**
[PLACEHOLDER: Sentry screenshot of live trace 157817ff20264170b0720c4dc4454585](https://deontewattsv1.sentry.io/explore/traces/trace/157817ff20264170b0720c4dc4454585)

**After fix: denied execute_tool span attributes**
[PLACEHOLDER: Sentry screenshot showing authz.decision=deny, authz.reason=grant_revoked, error.type=authorization_denied]

**Injection scenario, before and after**
[PLACEHOLDER: Sentry screenshots of live traces facc4e3f23bc41049e272234d32e0ef5 (before)](https://deontewattsv1.sentry.io/explore/traces/trace/facc4e3f23bc41049e272234d32e0ef5) and [8250043fe2fe4361a572a11a88e83cf2 (after)](https://deontewattsv1.sentry.io/explore/traces/trace/8250043fe2fe4361a572a11a88e83cf2)

**AI Agents dashboard (Overview, Models, Tools)**
[PLACEHOLDER: Sentry screenshot]

## Bonus

- **Conversations:** each scenario and mode runs under its own conversation ID set with `Sentry.setConversationId()`, so the Conversations view replays the user request, the tool call, the tool result, and the final answer for that run.
  [PLACEHOLDER: Sentry Conversations screenshot, e.g.] [before-fix conversation](https://deontewattsv1.sentry.io/explore/conversations/revtrace-2026-12-20T07-05-52-635Z-revocation-race-before/) and [after-fix conversation](https://deontewattsv1.sentry.io/explore/conversations/revtrace-2026-12-20T07-05-52-635Z-revocation-race-after/)
- **Broken tool calls:** the broken call here is not a crashed tool. It is a tool call that succeeds when it should have been refused. Tagging `authz.silent_authorization_failure` makes that visible in the trace and lets it be searched.
- **Wasted tokens:** the injection ticket adds input tokens (594 vs 438 input tokens per run) without changing the outcome in this run.

## Honest limits

- The grant registry, queue, and report store are in-memory stand-ins for a real authorization service and job queue.
- The revocation is triggered by the demo at a fixed point while the call is queued, so the race is reproduced deterministically.
- Results above come from one run per scenario and mode.

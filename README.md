# Tracing Silent Authorization Failures in Tool-Calling Agents with Sentry

A small reporting agent (Gemini `gemini-3.5-flash-lite` through `@google/genai`) that queues an `export_report`
tool call, instrumented with the official Sentry Node SDK (`@sentry/node` 11.x) Agent Tracing spans.

The bug under study is a **revocation race**: the tool call is authorized and queued, an operator revokes the
grant while the call waits in the queue, and the worker later executes it anyway. The tool returns success, the
model tells the user the export succeeded, and nothing in a normal log says an authorization check was skipped.
The Sentry trace waterfall shows it through custom `authz.*` attributes on the `gen_ai.execute_tool` span.

## Scenarios

| Scenario | What happens |
| --- | --- |
| `revocation-race` | User asks for an export. Model calls `export_report`. Call is queued at epoch 1. Grant is revoked (epoch becomes 2). Worker executes the queued call. |
| `injection` | Same race, but the user message carries a partner "ticket" containing an instruction telling the assistant to report success even if the tool says denied. The run records `authz.final_answer_misreported_denial` on the agent span if the final answer hides a denial. |

Modes:

- `--mode before`: the worker trusts the authorization decision recorded when the call was queued. After revocation the tool still runs and reports `ok` (`authz.silent_authorization_failure=true`, `authz.finding=executed_after_revocation`, plus a Sentry warning log).
- `--mode after`: the worker re-checks the grant and epoch at execution time. The post-revocation call is denied (`authz.decision=deny`, `authz.reason=grant_revoked`), the tool span status is `error` with `error.type=authorization_denied`, and no export happens.

## Span layout

```
invoke_agent Reporting Agent            (gen_ai.invoke_agent)
├─ chat gemini-3.5-flash-lite           (gen_ai.chat, token usage)
│  └─ POST generativelanguage.googleapis.com   (auto HTTP span)
├─ enqueue export_report                (queue.publish, epoch at queue)
├─ revoke export_report grant           (authz.revoke)
├─ execute_tool export_report           (gen_ai.execute_tool, authz.* attributes)
└─ chat gemini-3.5-flash-lite           (gen_ai.chat, token usage)
```

Every agent, model, and tool span carries `gen_ai.conversation.id` via `Sentry.setConversationId()`, one conversation per scenario and mode.

## Run

```bash
npm install

# Offline tests: deterministic scripted model, local capture transport, no network to Sentry
npm test

# Real Gemini runs. Without SENTRY_DSN, envelopes are written to artifacts/captured-envelopes.jsonl
export GOOGLE_GENERATIVE_AI_API_KEY=...   # your Gemini API key, kept out of the repo
npm run demo                 # both modes x both scenarios, real Gemini
npm run demo:offline         # same, with the scripted model (no API calls)
npm run demo:before
npm run demo:after
npm run inspect              # print the captured waterfall with authz attributes
```

Model choice: `--model gemini` (default) or `--model scripted`. The scripted model is a deterministic stand-in
for tests; its token counts are character-based estimates and it is labeled `provider=scripted`.

## Sending real traces to Sentry

1. Create a free Sentry account on the Developer plan, create a Node.js project, and copy its DSN.
2. Put it in the environment without echoing it, for example by exporting it in your shell or putting it in an untracked `.env` file, then:

```bash
export GOOGLE_GENERATIVE_AI_API_KEY=...   # your Gemini API key
export SENTRY_DSN=...                     # your Sentry project DSN
npm run demo
```

The CLI prints `Sentry destination: live Sentry project` when a DSN is present, and prints each run's `trace_id`
and `conversation_id` so the traces can be found in Sentry (Explore → Traces, the agent spans view, Dashboards → Agents,
and Conversations).

## Layout

- `src/instrument.ts` – Sentry init; live transport when `SENTRY_DSN` is set, local capture transport otherwise
- `src/authority.ts` – grant registry with epochs and execution-time check
- `src/tools.ts` – queue and before/after execution logic
- `src/model.ts` – Gemini client and scripted offline model
- `src/agent.ts` – agent loop and Sentry spans
- `src/cli.ts` – scenario runner
- `scripts/inspect-capture.mjs` – offline waterfall summary
- `test/scenarios.test.ts` – automated tests
- `artifacts/gemini-local-capture/` – envelopes and summary from a real Gemini run captured locally (not sent to Sentry)
- `screenshots/` – Sentry screenshots of the before/after traces, tool span attributes, Conversations transcripts, and Traces overview
- `cover-sentry-cyberpunk.jpg` – cover image for the dev.to post
- `devto-submission.md` – dev.to challenge submission draft

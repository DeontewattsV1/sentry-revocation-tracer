import "./instrument.js";
import { Sentry, LIVE, CAPTURE_FILE } from "./instrument.js";
import { runAgent, Scenario, RunResult } from "./agent.js";
import { GeminiModel, ModelClient, ScriptedModel } from "./model.js";
import { Mode } from "./authority.js";
import { mkdirSync, writeFileSync } from "node:fs";

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

async function main() {
  const modeArg = arg("mode", "both");
  const scenarioArg = arg("scenario", "revocation-race");
  const provider = arg("model", "gemini");
  const convPrefix = arg("conversation", `revtrace-${new Date().toISOString().replace(/[:.]/g, "-")}`);

  const modes: Mode[] = modeArg === "both" ? ["before", "after"] : [modeArg as Mode];
  const scenarios: Scenario[] = scenarioArg === "all" ? ["revocation-race", "injection"] : [scenarioArg as Scenario];
  const model: ModelClient = provider === "scripted" ? new ScriptedModel() : new GeminiModel();

  console.log(`Sentry destination: ${LIVE ? "live Sentry project (SENTRY_DSN set)" : `local capture file ${CAPTURE_FILE}`}`);
  console.log(`Model: ${model.provider} / ${model.model}`);

  const results: RunResult[] = [];
  for (const scenario of scenarios) {
    for (const mode of modes) {
      // One conversation per scenario+mode so the Conversations view shows each run separately.
      const conversationId = `${convPrefix}-${scenario}-${mode}`;
      const r = await runAgent({ mode, scenario, conversationId, model });
      results.push(r);
      console.log(
        [
          `[scenario=${scenario} mode=${mode}]`,
          `tool=${r.outcome?.status ?? "not_called"}`,
          `reason=${r.outcome?.reason ?? "-"}`,
          `silent_authz_failure=${r.outcome?.silentAuthorizationFailure ?? false}`,
          `exports=${r.exportsPerformed}`,
          `tokens=${r.tokens.input}/${r.tokens.output}`,
          `duration_ms=${r.durationMs}`,
          `trace_id=${r.traceId}`,
          `conversation_id=${conversationId}`,
        ].join(" "),
      );
      console.log(`   final answer: ${r.finalText.replace(/\s+/g, " ").slice(0, 300)}`);
    }
  }

  mkdirSync("artifacts", { recursive: true });
  const out = `artifacts/run-${provider}-${Date.now()}.json`;
  writeFileSync(out, JSON.stringify({ live: LIVE, provider: model.provider, model: model.model, results }, null, 2));
  console.log(`Run summary written to ${out}`);
  await Sentry.flush(10000);
}

main().catch(async (e) => {
  console.error("run failed:", (e as Error).message);
  await Sentry.flush(5000);
  process.exit(1);
});

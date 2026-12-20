// Sentry initialization. Must be imported before any other module.
// - If SENTRY_DSN is set, spans go to the real Sentry project.
// - If SENTRY_DSN is not set, a local capture transport records every envelope to
//   artifacts/captured-envelopes.jsonl so the run can be verified offline.
import * as Sentry from "@sentry/node";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

export const LIVE = Boolean(process.env.SENTRY_DSN);
export const CAPTURE_FILE = resolve(
  process.env.SENTRY_CAPTURE_FILE ?? "artifacts/captured-envelopes.jsonl",
);

// Placeholder DSN used only for offline capture; it is never contacted.
const OFFLINE_DSN = "https://offline@127.0.0.1/0";

function captureTransport() {
  mkdirSync(dirname(CAPTURE_FILE), { recursive: true });
  return {
    send: async (envelope: unknown) => {
      const [headers, items] = envelope as [Record<string, unknown>, Array<[Record<string, unknown>, unknown]>];
      appendFileSync(
        CAPTURE_FILE,
        JSON.stringify({ headers, items: items.map(([h, p]) => ({ header: h, payload: p })) }) + "\n",
      );
      return { statusCode: 200 };
    },
    flush: async () => true,
  };
}

Sentry.init({
  dsn: process.env.SENTRY_DSN ?? OFFLINE_DSN,
  environment: process.env.SENTRY_ENVIRONMENT ?? (LIVE ? "challenge-live" : "local-capture"),
  release: "sentry-revocation-tracer@1.0.0",
  tracesSampleRate: 1.0,
  _experiments: { enableLogs: true },
  ...(LIVE ? {} : { transport: captureTransport as never }),
});

export { Sentry };

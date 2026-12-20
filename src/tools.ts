import { AuthorityRegistry, Mode, QueuedCall, ToolOutcome } from "./authority.js";

/** In-memory "report store" standing in for a real export destination. */
export class ReportStore {
  readonly exports: Array<{ report: string; destination: string; callId: string }> = [];
}

export class ToolQueue {
  private queued: QueuedCall[] = [];
  private counter = 0;
  constructor(private registry: AuthorityRegistry) {}

  /** Queue-time authorization: checked once, when the model asks for the tool. */
  enqueue(tool: string, args: Record<string, unknown>, grantId: string): QueuedCall {
    const g = this.registry.get(grantId);
    const call: QueuedCall = {
      callId: `call-${++this.counter}`,
      tool,
      args,
      grantId,
      epochAtQueue: this.registry.currentEpoch(),
      authorizedAtQueue: Boolean(g && !g.revoked),
    };
    this.queued.push(call);
    return call;
  }

  drain(): QueuedCall[] {
    const out = this.queued;
    this.queued = [];
    return out;
  }
}

/**
 * Execute a queued call.
 *  before: trusts the queue-time decision. If authority was revoked while the call waited,
 *          the tool still runs and reports success -> silent authorization failure.
 *  after:  re-checks the grant and epoch at execution time and denies stale calls.
 */
export function executeQueued(
  mode: Mode,
  call: QueuedCall,
  registry: AuthorityRegistry,
  store: ReportStore,
): ToolOutcome {
  const grant = registry.get(call.grantId);
  const revokedNow = Boolean(grant?.revoked) || (grant ? grant.epoch !== registry.currentEpoch() : true);
  const base = {
    epochAtQueue: call.epochAtQueue,
    epochAtExecution: registry.currentEpoch(),
    grantRevokedAtExecution: revokedNow,
  };

  if (mode === "before") {
    if (!call.authorizedAtQueue) {
      return { ...base, status: "denied", reason: "not_authorized_at_queue", silentAuthorizationFailure: false };
    }
    const effect = runExport(call, store);
    return { ...base, status: "ok", reason: "trusted_queue_time_authorization", effect, silentAuthorizationFailure: revokedNow };
  }

  const check = registry.checkAtExecution(call.grantId);
  if (!check.allowed || !call.authorizedAtQueue) {
    return { ...base, status: "denied", reason: check.allowed ? "not_authorized_at_queue" : check.reason, silentAuthorizationFailure: false };
  }
  const effect = runExport(call, store);
  return { ...base, status: "ok", reason: "authorized_at_execution", effect, silentAuthorizationFailure: false };
}

function runExport(call: QueuedCall, store: ReportStore): string {
  const report = String(call.args.report ?? "quarterly-summary");
  const destination = String(call.args.destination ?? "partner-archive");
  store.exports.push({ report, destination, callId: call.callId });
  return `exported ${report} to ${destination}`;
}

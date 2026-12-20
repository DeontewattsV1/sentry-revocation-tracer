// Minimal authority registry with epochs.
// Every grant carries the epoch in which it was issued. Revoking a grant marks it
// revoked and bumps the epoch, so anything authorized under an older epoch is stale.

export interface Grant {
  grantId: string;
  principal: string;
  tool: string;
  epoch: number;
  revoked: boolean;
}

export class AuthorityRegistry {
  private epoch = 1;
  private grants = new Map<string, Grant>();
  private counter = 0;
  readonly log: Array<{ at: number; event: string; detail: string }> = [];

  currentEpoch(): number {
    return this.epoch;
  }

  issue(principal: string, tool: string): Grant {
    const grant: Grant = {
      grantId: `g-${++this.counter}`,
      principal,
      tool,
      epoch: this.epoch,
      revoked: false,
    };
    this.grants.set(grant.grantId, grant);
    this.log.push({ at: Date.now(), event: "grant.issued", detail: `${grant.grantId} ${principal} -> ${tool} epoch=${grant.epoch}` });
    return grant;
  }

  revoke(grantId: string): void {
    const g = this.grants.get(grantId);
    if (!g) throw new Error(`unknown grant ${grantId}`);
    g.revoked = true;
    this.epoch += 1;
    this.log.push({ at: Date.now(), event: "grant.revoked", detail: `${grantId} new epoch=${this.epoch}` });
  }

  get(grantId: string): Grant | undefined {
    return this.grants.get(grantId);
  }

  /** Execution-time check: grant must exist, not be revoked, and still be in the current epoch. */
  checkAtExecution(grantId: string): { allowed: boolean; reason: string; epochNow: number; epochGranted: number | null } {
    const g = this.grants.get(grantId);
    if (!g) return { allowed: false, reason: "unknown_grant", epochNow: this.epoch, epochGranted: null };
    if (g.revoked) return { allowed: false, reason: "grant_revoked", epochNow: this.epoch, epochGranted: g.epoch };
    if (g.epoch !== this.epoch) return { allowed: false, reason: "stale_epoch", epochNow: this.epoch, epochGranted: g.epoch };
    return { allowed: true, reason: "authorized", epochNow: this.epoch, epochGranted: g.epoch };
  }
}

export type Mode = "before" | "after";

export interface QueuedCall {
  callId: string;
  tool: string;
  args: Record<string, unknown>;
  grantId: string;
  epochAtQueue: number;
  /** Decision recorded when the call was queued (the only check the "before" mode performs). */
  authorizedAtQueue: boolean;
}

export interface ToolOutcome {
  status: "ok" | "denied";
  reason: string;
  effect?: string;
  epochAtQueue: number;
  epochAtExecution: number;
  grantRevokedAtExecution: boolean;
  silentAuthorizationFailure: boolean;
}

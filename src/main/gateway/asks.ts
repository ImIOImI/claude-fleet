// On-demand network requests (D253). The handler is pluggable: the app's
// popup (`accessRequests.ts`) replaces the default, which denies and records an
// audit row.

import { ControlHttpError, type AskEvent, type DecisionEvent, type GatekeeperClient } from './control.js';

export type AskDecision = 'allow' | 'deny';
/** Null leaves the ask unanswered; the gateway times it out. */
export type AskHandler = (ask: AskEvent) => Promise<AskDecision | null>;
/** A gatekeeper `decision` event for an ask (timeout, or settled by a state push). */
export type AskSettledListener = (e: DecisionEvent & { askId: string }) => void;

export interface AskAudit {
  (row: { ask: AskEvent; decision: AskDecision; reason: string }): void;
}

export function denyingAskHandler(audit: AskAudit): AskHandler {
  return async (ask) => {
    audit({ ask, decision: 'deny', reason: 'no approver connected' });
    return 'deny';
  };
}

export class AskRouter {
  private handler: AskHandler;
  private onSettled: AskSettledListener | null = null;

  constructor(private readonly fallback: AskHandler) {
    this.handler = fallback;
  }

  /** Null restores the default. */
  setHandler(h: AskHandler | null, onSettled?: AskSettledListener | null): void {
    this.handler = h ?? this.fallback;
    this.onSettled = h ? (onSettled ?? null) : null;
  }

  settled(e: DecisionEvent): void {
    if (!e.askId || !this.onSettled) return;
    try {
      this.onSettled(e as DecisionEvent & { askId: string });
    } catch {
      /* a listener never breaks the event stream */
    }
  }

  /** Runs the handler and posts its decision; a throwing handler denies. An ask the gateway already settled (404) is not an error. */
  async handle(client: Pick<GatekeeperClient, 'decideAsk'>, ask: AskEvent): Promise<AskDecision | null> {
    let decision: AskDecision | null;
    try {
      const d = await this.handler(ask);
      decision = d === null ? null : d === 'allow' ? 'allow' : 'deny';
    } catch {
      decision = 'deny';
    }
    if (decision === null) return null;
    try {
      await client.decideAsk(ask.askId, decision);
    } catch (e) {
      if (!(e instanceof ControlHttpError && e.status === 404)) throw e;
    }
    return decision;
  }
}

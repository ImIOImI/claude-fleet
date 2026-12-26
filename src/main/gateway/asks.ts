// On-demand network requests (D253). The handler is pluggable: the popup
// (PR 4) replaces the default, which denies and records an audit row.

import type { AskEvent, GatekeeperClient } from './control.js';

export type AskDecision = 'allow' | 'deny';
export type AskHandler = (ask: AskEvent) => Promise<AskDecision>;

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

  constructor(private readonly fallback: AskHandler) {
    this.handler = fallback;
  }

  /** Null restores the default. */
  setHandler(h: AskHandler | null): void {
    this.handler = h ?? this.fallback;
  }

  /** Runs the handler and posts its decision; a throwing handler denies. */
  async handle(client: Pick<GatekeeperClient, 'decideAsk'>, ask: AskEvent): Promise<AskDecision> {
    let decision: AskDecision;
    try {
      decision = (await this.handler(ask)) === 'allow' ? 'allow' : 'deny';
    } catch {
      decision = 'deny';
    }
    await client.decideAsk(ask.askId, decision);
    return decision;
  }
}

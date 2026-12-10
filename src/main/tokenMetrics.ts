// Token spend as OTel counters, fed by transcript ingest. Recorded on the global
// meter: a no-op until a MeterProvider is registered (desktop perf.ts, host otel.ts).
import { metrics, type Attributes, type Counter, type MeterProvider } from '@opentelemetry/api';
import { costFor } from './pricing.js';
import { PARTITION_PREFIX } from './publish/protocol.js';

export const TOKEN_USAGE_METRIC = 'claude_fleet.token.usage';
export const COST_USAGE_METRIC = 'claude_fleet.cost.usage';

export interface TokenUsage {
  model: string | null;
  serviceTier: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}

const TOKEN_TYPES = [
  ['input', 'inputTokens'],
  ['output', 'outputTokens'],
  ['cache_read', 'cacheReadInputTokens'],
  ['cache_creation', 'cacheCreationInputTokens'],
] as const;

let bound: { provider: MeterProvider; tokens: Counter; cost: Counter } | null = null;

// The API has no proxy meter: a counter made before (or across) a provider swap stays no-op.
function counters(): { tokens: Counter; cost: Counter } {
  const provider = metrics.getMeterProvider();
  if (bound?.provider !== provider) {
    const meter = provider.getMeter('claude-fleet');
    bound = {
      provider,
      tokens: meter.createCounter(TOKEN_USAGE_METRIC, { unit: '{token}', description: 'Claude tokens by type, from ingested transcripts' }),
      cost: meter.createCounter(COST_USAGE_METRIC, { unit: 'USD', description: 'Claude spend at list price, from ingested transcripts' }),
    };
  }
  return bound;
}

/** `usages` must be newly inserted events only, so replays never double-count. Published copies are skipped: their publisher counts them. */
export function recordTokenUsage(workspaceId: string, usages: readonly TokenUsage[], attrs: Attributes = {}): void {
  if (usages.length === 0 || workspaceId.startsWith(PARTITION_PREFIX)) return;
  const { tokens, cost } = counters();
  for (const u of usages) {
    const base: Attributes = { ...attrs, workspace_id: workspaceId, model: u.model ?? 'unknown', service_tier: u.serviceTier ?? 'standard' };
    for (const [type, key] of TOKEN_TYPES) if (u[key] > 0) tokens.add(u[key], { ...base, type });
    const usd = costFor(u.model, u.serviceTier, u);
    if (usd > 0) cost.add(usd, base);
  }
}

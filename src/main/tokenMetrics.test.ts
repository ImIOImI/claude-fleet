import { afterEach, describe, expect, it } from 'vitest';
import { metrics, type Attributes } from '@opentelemetry/api';
import { AggregationTemporality, InMemoryMetricExporter, MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { COST_USAGE_METRIC, recordTokenUsage, TOKEN_USAGE_METRIC, type TokenUsage } from './tokenMetrics.js';
import { costFor } from './pricing.js';
import { PARTITION_PREFIX } from './publish/protocol.js';

const OPUS: TokenUsage = {
  model: 'claude-opus-4-7', serviceTier: 'standard',
  inputTokens: 10, outputTokens: 20, cacheReadInputTokens: 1000, cacheCreationInputTokens: 0
};

function install(): { exporter: InMemoryMetricExporter; provider: MeterProvider } {
  const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const provider = new MeterProvider({ readers: [new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 })] });
  metrics.setGlobalMeterProvider(provider);
  return { exporter, provider };
}

async function points(m: { exporter: InMemoryMetricExporter; provider: MeterProvider }, name: string) {
  await m.provider.forceFlush();
  return m.exporter.getMetrics().flatMap((rm) => rm.scopeMetrics).flatMap((sm) => sm.metrics)
    .filter((x) => x.descriptor.name === name)
    .flatMap((x) => (x.dataPoints as Array<{ value: unknown; attributes: Attributes }>).map((dp) => ({ value: dp.value as number, attrs: dp.attributes })));
}

afterEach(() => metrics.disable());

describe('recordTokenUsage', () => {
  it('counts each non-zero token type and the list-price cost, tagged with workspace and caller attributes', async () => {
    const m = install();
    recordTokenUsage('ws1', [OPUS, OPUS], { origin: 'host', owner: 'alice' });
    const tokens = await points(m, TOKEN_USAGE_METRIC);
    const byType = Object.fromEntries(tokens.map((p) => [p.attrs.type, p.value]));
    expect(byType).toEqual({ input: 20, output: 40, cache_read: 2000 });
    expect(tokens[0].attrs).toMatchObject({ workspace_id: 'ws1', model: 'claude-opus-4-7', service_tier: 'standard', origin: 'host', owner: 'alice' });
    const [cost] = await points(m, COST_USAGE_METRIC);
    expect(cost.value).toBeCloseTo(2 * costFor(OPUS.model, OPUS.serviceTier, OPUS), 10);
    expect(cost.attrs).not.toHaveProperty('type');
  });

  it('skips published partitions: the publisher already counted them', async () => {
    const m = install();
    recordTokenUsage(`${PARTITION_PREFIX}x`, [OPUS]);
    expect(await points(m, TOKEN_USAGE_METRIC)).toEqual([]);
  });

  it('records no cost for an unpriced model but still counts its tokens', async () => {
    const m = install();
    recordTokenUsage('ws1', [{ ...OPUS, model: 'qwen3-coder:30b' }]);
    expect(await points(m, TOKEN_USAGE_METRIC)).toHaveLength(3);
    expect(await points(m, COST_USAGE_METRIC)).toEqual([]);
  });

  it('rebinds to a provider registered after the first call', async () => {
    recordTokenUsage('ws1', [OPUS]);
    const m = install();
    recordTokenUsage('ws1', [OPUS]);
    expect((await points(m, TOKEN_USAGE_METRIC)).find((p) => p.attrs.type === 'input')?.value).toBe(10);
  });
});

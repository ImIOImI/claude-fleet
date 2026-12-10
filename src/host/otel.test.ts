import { afterEach, describe, expect, it } from 'vitest';
import { metrics } from '@opentelemetry/api';
import { AggregationTemporality, InMemoryMetricExporter } from '@opentelemetry/sdk-metrics';
import { recordTokenUsage, TOKEN_USAGE_METRIC } from '../main/tokenMetrics.js';
import { createLogger } from './log.js';
import { HOST_SERVICE_NAME, hostOtlpEnabled, startHostMetrics } from './otel.js';

afterEach(() => metrics.disable());

describe('hostOtlpEnabled', () => {
  it.each([
    [{}, false],
    [{ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://dd-agent:4318' }, true],
    [{ OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'http://dd-agent:4318/v1/metrics' }, true],
    [{ OTEL_EXPORTER_OTLP_ENDPOINT: '  ' }, false],
    [{ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://x', OTEL_SDK_DISABLED: 'true' }, false],
    [{ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://x', OTEL_METRICS_EXPORTER: 'none' }, false],
    [{ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://x', OTEL_METRICS_EXPORTER: 'console,otlp' }, true]
  ])('%j → %s', (env, want) => {
    expect(hostOtlpEnabled(env)).toBe(want);
  });
});

describe('startHostMetrics', () => {
  it('stays off without an endpoint', () => {
    expect(startHostMetrics({}, createLogger(() => undefined))).toBeNull();
  });

  it('exports token usage under the fleet-host service, overridable by OTEL_SERVICE_NAME, and flushes on stop', async () => {
    const exporter = new InMemoryMetricExporter(AggregationTemporality.DELTA);
    const m = startHostMetrics({ OTEL_METRIC_EXPORT_INTERVAL: '600000' }, createLogger(() => undefined), exporter)!;
    recordTokenUsage('ws1', [{ model: 'claude-opus-4-7', serviceTier: null, inputTokens: 5, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 }]);
    await m.stop();
    const rm = exporter.getMetrics();
    expect(rm[0].resource.attributes['service.name']).toBe(HOST_SERVICE_NAME);
    const dp = rm.flatMap((r) => r.scopeMetrics).flatMap((s) => s.metrics).find((x) => x.descriptor.name === TOKEN_USAGE_METRIC)!.dataPoints[0];
    expect(dp.value).toBe(5);
    expect(dp.attributes).toMatchObject({ workspace_id: 'ws1', type: 'input' });
  });

  it('takes the service name from OTEL_SERVICE_NAME', async () => {
    const exporter = new InMemoryMetricExporter(AggregationTemporality.DELTA);
    process.env.OTEL_SERVICE_NAME = 'fleet-agent';
    try {
      const m = startHostMetrics({}, createLogger(() => undefined), exporter)!;
      recordTokenUsage('ws1', [{ model: null, serviceTier: null, inputTokens: 1, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 }]);
      await m.stop();
      expect(exporter.getMetrics()[0].resource.attributes['service.name']).toBe('fleet-agent');
    } finally {
      delete process.env.OTEL_SERVICE_NAME;
    }
  });
});

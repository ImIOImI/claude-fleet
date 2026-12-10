// OTLP metrics for the host (token spend from tokenMetrics.ts). Configured only by the
// standard OTEL_* env vars, which the OTLP exporter reads itself (endpoint, headers, temporality).
import { metrics } from '@opentelemetry/api';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { defaultResource, detectResources, envDetector, resourceFromAttributes } from '@opentelemetry/resources';
import { MeterProvider, PeriodicExportingMetricReader, type PushMetricExporter } from '@opentelemetry/sdk-metrics';
import type { Logger } from './log.js';

export const HOST_SERVICE_NAME = 'fleet-host';
export const DEFAULT_EXPORT_INTERVAL_MS = 60_000;

export interface HostMetrics {
  /** Flushes the last interval; never rejects. */
  stop(): Promise<void>;
}

export function hostOtlpEnabled(env: NodeJS.ProcessEnv): boolean {
  if (env.OTEL_SDK_DISABLED?.trim().toLowerCase() === 'true') return false;
  if (env.OTEL_METRICS_EXPORTER !== undefined && !env.OTEL_METRICS_EXPORTER.split(',').map((s) => s.trim()).includes('otlp')) return false;
  return Boolean(env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT?.trim() || env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim());
}

/** Null (meter stays no-op) unless an OTLP endpoint is configured. */
export function startHostMetrics(env: NodeJS.ProcessEnv, log: Logger, exporter?: PushMetricExporter): HostMetrics | null {
  if (!exporter && !hostOtlpEnabled(env)) return null;
  const interval = Number(env.OTEL_METRIC_EXPORT_INTERVAL);
  const provider = new MeterProvider({
    // OTEL_SERVICE_NAME / OTEL_RESOURCE_ATTRIBUTES win over the default name.
    resource: defaultResource()
      .merge(resourceFromAttributes({ 'service.name': HOST_SERVICE_NAME }))
      .merge(detectResources({ detectors: [envDetector] })),
    readers: [new PeriodicExportingMetricReader({
      exporter: exporter ?? new OTLPMetricExporter(),
      exportIntervalMillis: Number.isFinite(interval) && interval > 0 ? interval : DEFAULT_EXPORT_INTERVAL_MS
    })]
  });
  metrics.setGlobalMeterProvider(provider);
  log.log('info', 'otlp metrics export on', {
    endpoint: env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT ?? env.OTEL_EXPORTER_OTLP_ENDPOINT ?? null
  });
  return {
    async stop() {
      await provider.shutdown().catch((err: unknown) => log.log('warn', 'otlp metrics flush failed', { error: (err as Error).message }));
      metrics.disable();
    }
  };
}

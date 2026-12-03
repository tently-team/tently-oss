import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { Resource } from '@opentelemetry/resources';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';

export interface OtelInitOptions {
  service: string;
  version?: string;
  /** OTLP HTTP endpoint. Defaults to OTEL_EXPORTER_OTLP_ENDPOINT. */
  endpoint?: string;
}

let sdk: NodeSDK | null = null;

/**
 * Start the OpenTelemetry Node SDK for a service, exporting spans over OTLP
 * HTTP. No-ops cleanly when no endpoint is configured — returns false and starts
 * nothing, so local dev/CI stay quiet without a collector. Call once at startup,
 * before other modules that create spans are imported where possible.
 */
export function initOtel(options: OtelInitOptions): boolean {
  if (sdk) return true;
  const endpoint = options.endpoint ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!endpoint) {
    return false;
  }

  sdk = new NodeSDK({
    resource: new Resource({
      [ATTR_SERVICE_NAME]: options.service,
      [ATTR_SERVICE_VERSION]: options.version ?? '0.0.0',
    }),
    traceExporter: new OTLPTraceExporter({ url: `${endpoint.replace(/\/$/, '')}/v1/traces` }),
  });
  sdk.start();
  return true;
}

/** Gracefully flush and shut down the OTel SDK. Safe if never started. */
export async function shutdownOtel(): Promise<void> {
  if (sdk) {
    await sdk.shutdown();
    sdk = null;
  }
}

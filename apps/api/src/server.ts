import { closeSentry, initObservability, shutdownOtel } from '@repo/observability';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';

/** Process entrypoint: build the app and start listening. */
async function main() {
  // Init telemetry first so spans/errors from startup are captured. No-ops
  // cleanly when SENTRY_DSN / OTEL_EXPORTER_OTLP_ENDPOINT are unset.
  initObservability({ service: 'tently-api' });

  const config = loadConfig();
  const app = await buildApp({ config });

  const shutdown = async (signal: string) => {
    app.log.info(`Received ${signal}, shutting down…`);
    await app.close();
    await shutdownOtel();
    await closeSentry();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  try {
    await app.listen({ port: config.API_PORT, host: config.API_HOST });
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

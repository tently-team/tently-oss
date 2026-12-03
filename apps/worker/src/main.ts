import { startHealthServer } from './health.js';
import { startWorker } from './index.js';

/** Process entrypoint: start the worker and consume jobs until signalled. */
async function main() {
  // Liveness first, marked not-ready, so k8s can probe during queue startup.
  const health = await startHealthServer();

  const worker = await startWorker();
  health.setReady(true);
  console.log('[worker] started; consuming jobs');

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    // A second signal during shutdown must not re-run stop()/close() or flip the
    // exit code — ignore it and let the first pass finish.
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[worker] received ${signal}, stopping…`);
    health.setReady(false);
    let code = 0;
    try {
      await worker.stop();
      await health.close();
    } catch (err) {
      console.error('[worker] error during shutdown:', err);
      code = 1;
    }
    process.exit(code);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[worker] failed to start:', err);
  process.exit(1);
});

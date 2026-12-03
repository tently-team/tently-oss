/**
 * Minimal liveness/readiness HTTP server for the worker.
 *
 * The worker is a pg-boss *consumer* — it has no HTTP surface of its own, so
 * Kubernetes has nothing to probe. This tiny server gives k8s a target:
 *   - GET /health  — liveness: the process is up and the event loop responsive.
 *   - GET /ready   — readiness: the job queue has started and is consuming.
 *
 * It is started from the process entrypoint (`main.ts`) *after* the queue is
 * running, so `startWorker` stays HTTP-free and unit tests are unaffected.
 */
import { type Server, createServer } from 'node:http';

export interface HealthServerOptions {
  /** Port to listen on. Defaults to WORKER_HEALTH_PORT or 3002. */
  port?: number;
  /** Host to bind. Defaults to 0.0.0.0 (all interfaces — required in a container). */
  host?: string;
}

export interface HealthServerHandle {
  /** Flip readiness. Set true once the queue is consuming, false while draining. */
  setReady: (ready: boolean) => void;
  close: () => Promise<void>;
  /** The bound port (useful when port 0 was requested in tests). */
  port: number;
}

/** Start the health server. Returns a handle to toggle readiness and shut down. */
export function startHealthServer(opts: HealthServerOptions = {}): Promise<HealthServerHandle> {
  const port = opts.port ?? Number(process.env.WORKER_HEALTH_PORT ?? 3002);
  const host = opts.host ?? '0.0.0.0';
  let ready = false;

  const server: Server = createServer((req, res) => {
    const url = req.url ?? '/';
    if (url === '/health' || url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', uptime: process.uptime() }));
      return;
    }
    if (url === '/ready' || url === '/readyz') {
      res.writeHead(ready ? 200 : 503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: ready ? 'ready' : 'not-ready' }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'not-found' }));
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : port;
      resolve({
        setReady: (value: boolean) => {
          ready = value;
        },
        close: () =>
          new Promise<void>((res, rej) => server.close((err) => (err ? rej(err) : res()))),
        port: boundPort,
      });
    });
  });
}

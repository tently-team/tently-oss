/**
 * Worker-side proxies for the in-sandbox review server: {@link RemoteCodeGraph}
 * and {@link RemoteWorkspaceReader} implement the `@repo/core` ports by
 * forwarding each call over an {@link RpcTransport}. Every reviewer mode and
 * adapter that takes a `CodeGraph` / `WorkspaceReader` works unchanged on top.
 *
 * Results are validated against `protocol.ts` before they reach the reviewer:
 * the sandbox holds untrusted repo content, so an off-contract response fails
 * here, loudly, instead of flowing into a prompt.
 */
import type {
  ChangedSymbolsResult,
  GrepHit,
  GrepQuery,
  ImpactQuery,
  ImpactResult,
  ReadRange,
  SymbolContextResult,
  SymbolSearchResult,
  TraceResult,
  WorkspaceReader,
} from '@repo/core';
import type { IndexableCodeGraph } from '../codegraph.js';
import {
  HEALTH_PATH,
  RPC_AUTH_HEADER,
  RPC_PATH,
  type RpcArgs,
  type RpcOp,
  type RpcResult,
  rpcResponseSchema,
  rpcResultSchemas,
} from './protocol.js';

/** Send one call and return its validated result. Throws on a transport or target error. */
export type RpcTransport = <O extends RpcOp>(op: O, args: RpcArgs<O>) => Promise<RpcResult<O>>;

/** Raised when the sandbox answers with an error — carries the target's own message. */
export class SandboxRpcError extends Error {
  constructor(op: string, message: string) {
    super(`sandbox ${op} failed: ${message}`);
    this.name = 'SandboxRpcError';
  }
}

export interface HttpTransportOptions {
  /** Base URL of the server, e.g. `https://8080-<id>.e2b.app`. */
  baseUrl: string;
  /** Per-sandbox bearer secret the server checks. */
  token: string;
  /** Extra headers on every request (E2B's `e2b-traffic-access-token`). */
  headers?: Record<string, string>;
  /** Per-call budget. `index` on a large repo is the slow one. */
  timeoutMs?: number;
  /** Injectable for tests. */
  fetch?: typeof fetch;
}

/** Default per-call budget: generous enough for `index` on a large repo. */
const DEFAULT_CALL_TIMEOUT_MS = 10 * 60_000;

/** An {@link RpcTransport} over HTTPS `fetch`. */
export function httpTransport(opts: HttpTransportOptions): RpcTransport {
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  return async (op, args) => {
    const res = await doFetch(`${opts.baseUrl}${RPC_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [RPC_AUTH_HEADER]: `Bearer ${opts.token}`,
        ...opts.headers,
      },
      body: JSON.stringify({ op, args }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new SandboxRpcError(op, `HTTP ${res.status} with a non-JSON body`);
    }
    const envelope = rpcResponseSchema.safeParse(body);
    if (!envelope.success) throw new SandboxRpcError(op, `HTTP ${res.status}, malformed response`);
    if (!envelope.data.ok) throw new SandboxRpcError(op, envelope.data.error);
    const result = rpcResultSchemas[op].safeParse(envelope.data.result);
    if (!result.success) {
      throw new SandboxRpcError(op, `result off contract: ${result.error.message}`);
    }
    return result.data as RpcResult<typeof op>;
  };
}

/**
 * Poll `GET /health` until the server answers, or give up. The server is
 * started in the background, so the first calls may land before it listens.
 */
export async function waitForHealthy(opts: {
  baseUrl: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  intervalMs?: number;
  fetch?: typeof fetch;
}): Promise<void> {
  const doFetch = opts.fetch ?? fetch;
  const deadline = Date.now() + (opts.timeoutMs ?? 30_000);
  const interval = opts.intervalMs ?? 250;
  let lastError = 'no response';
  while (Date.now() < deadline) {
    try {
      const res = await doFetch(`${opts.baseUrl}${HEALTH_PATH}`, {
        headers: opts.headers,
        signal: AbortSignal.timeout(5_000),
      });
      if (res.ok) return;
      lastError = `HTTP ${res.status}`;
    } catch (error) {
      lastError = (error as Error).message;
    }
    await new Promise((r) => setTimeout(r, interval));
  }
  throw new Error(`sandbox server never became healthy (${lastError})`);
}

/** `CodeGraph` over the sandbox. `index()` builds the graph where the code lives. */
export class RemoteCodeGraph implements IndexableCodeGraph {
  constructor(private readonly call: RpcTransport) {}

  async index(): Promise<void> {
    await this.call('index', {});
  }

  impact(query: ImpactQuery): Promise<ImpactResult> {
    return this.call('impact', query);
  }

  detectChanges(baseRef: string): Promise<ChangedSymbolsResult> {
    return this.call('detectChanges', { baseRef });
  }

  symbolContext(query: ImpactQuery): Promise<SymbolContextResult> {
    return this.call('symbolContext', query);
  }

  trace(from: ImpactQuery, to: ImpactQuery): Promise<TraceResult> {
    return this.call('trace', { from, to });
  }

  search(query: string): Promise<SymbolSearchResult> {
    return this.call('search', { query });
  }
}

/** `WorkspaceReader` over the sandbox's checkout (sandboxing of paths happens there). */
export class RemoteWorkspaceReader implements WorkspaceReader {
  constructor(private readonly call: RpcTransport) {}

  readFile(path: string, range?: ReadRange): Promise<string> {
    return this.call('readFile', range ? { path, range } : { path });
  }

  grep(query: GrepQuery): Promise<GrepHit[]> {
    return this.call('grep', query);
  }

  readFileAt(ref: string, path: string): Promise<string | null> {
    return this.call('readFileAt', { ref, path });
  }
}

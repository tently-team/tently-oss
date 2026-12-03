/**
 * The review server that runs INSIDE the E2B sandbox. It owns the checkout and
 * the indexed code graph, and answers the worker's `CodeGraph` /
 * `WorkspaceReader` calls over HTTP (see `protocol.ts`).
 *
 * Split in two so the logic is testable without a sandbox or a socket:
 * - {@link dispatch} — pure routing of one validated request onto the targets;
 * - {@link createRpcServer} — the thin `node:http` layer: bearer-token check,
 *   body parsing, and the response envelope.
 *
 * The entry point that wires the real `SdkCodeGraph` + `FsWorkspaceReader` and
 * listens is `server-main.ts`; it is bundled into one file and uploaded into the
 * sandbox for each review.
 */
import { timingSafeEqual } from 'node:crypto';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { CodeGraph, WorkspaceReader } from '@repo/core';
import {
  HEALTH_PATH,
  RPC_AUTH_HEADER,
  RPC_PATH,
  type RpcRequest,
  type RpcResponse,
  rpcRequestSchema,
} from './protocol.js';

/** What the server serves: the graph (with its one-off `index`) and the checkout. */
export interface RpcTargets {
  graph: CodeGraph & { index(): Promise<void> };
  workspace: WorkspaceReader;
}

/** Largest request body accepted — calls are small; anything bigger is abuse. */
const MAX_BODY_BYTES = 256 * 1024;

/** Route one validated request to its target. Returns the raw result. */
export async function dispatch(req: RpcRequest, targets: RpcTargets): Promise<unknown> {
  const { graph, workspace } = targets;
  switch (req.op) {
    case 'index':
      await graph.index();
      return null;
    case 'impact':
      return graph.impact(req.args);
    case 'detectChanges':
      return graph.detectChanges(req.args.baseRef);
    case 'symbolContext':
      return graph.symbolContext(req.args);
    case 'trace':
      return graph.trace(req.args.from, req.args.to);
    case 'search':
      return graph.search(req.args.query);
    case 'readFile':
      return workspace.readFile(req.args.path, req.args.range);
    case 'grep':
      return workspace.grep(req.args);
    case 'readFileAt':
      if (!workspace.readFileAt) throw new Error('this workspace cannot read history');
      return workspace.readFileAt(req.args.ref, req.args.path);
  }
}

/** Constant-time bearer check, so the token can't be recovered by timing. */
export function isAuthorized(header: string | undefined, token: string): boolean {
  if (!header) return false;
  const expected = Buffer.from(`Bearer ${token}`);
  const actual = Buffer.from(header);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * The HTTP server. Every route except `GET /health` requires the per-sandbox
 * bearer token; a call is answered `200` with the envelope even when the target
 * throws, so the worker surfaces the target's own error message.
 */
export function createRpcServer(opts: { token: string; targets: RpcTargets }): Server {
  const { token, targets } = opts;
  return createServer((req, res) => {
    void handle(req, res, token, targets);
  });
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
  targets: RpcTargets,
): Promise<void> {
  if (req.method === 'GET' && req.url === HEALTH_PATH) {
    return send(res, 200, { ok: true, result: null });
  }
  if (req.method !== 'POST' || req.url !== RPC_PATH) {
    return send(res, 404, { ok: false, error: 'not found' });
  }
  if (!isAuthorized(req.headers[RPC_AUTH_HEADER], token)) {
    return send(res, 401, { ok: false, error: 'unauthorized' });
  }

  let body: unknown;
  try {
    body = JSON.parse(await readBody(req));
  } catch (error) {
    return send(res, 400, { ok: false, error: `bad request: ${(error as Error).message}` });
  }
  const parsed = rpcRequestSchema.safeParse(body);
  if (!parsed.success) {
    return send(res, 400, { ok: false, error: `invalid request: ${parsed.error.message}` });
  }

  try {
    const result = await dispatch(parsed.data, targets);
    send(res, 200, { ok: true, result });
  } catch (error) {
    send(res, 200, { ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function send(res: ServerResponse, status: number, payload: RpcResponse): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

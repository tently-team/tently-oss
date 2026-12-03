/**
 * The wire protocol between the worker and the review server running inside an
 * E2B sandbox. One `POST /rpc` endpoint, one JSON body per call: `{ op, args }`
 * in, `{ ok: true, result }` or `{ ok: false, error }` out.
 *
 * The ops are exactly the `CodeGraph` + `WorkspaceReader` ports from
 * `@repo/core` (plus `index`), so the worker-side proxies in `remote.ts` are a
 * mechanical pass-through and the sandbox runs the SAME `SdkCodeGraph` /
 * `FsWorkspaceReader` code the local path runs — graph behavior cannot drift
 * between backends.
 *
 * Zod-first (CLAUDE.md §2): request args are validated on the server (the worker
 * is trusted, but a malformed call should fail loudly, not half-run), and every
 * result is validated on the worker, because the sandbox holds untrusted repo
 * content and must not be able to hand the reviewer an off-contract shape.
 */
import {
  type ImpactResult,
  changedSymbolsResultSchema,
  graphSymbolSchema,
  impactedSymbolSchema,
  symbolContextResultSchema,
  symbolSearchResultSchema,
  traceResultSchema,
} from '@repo/core';
import { z } from 'zod';

const impactQuerySchema = z.object({
  uid: z.string().optional(),
  name: z.string().optional(),
  filePath: z.string().optional(),
  kind: z.string().optional(),
  direction: z.enum(['upstream', 'downstream']).optional(),
  maxDepth: z.number().int().optional(),
});

const readRangeSchema = z.object({
  startLine: z.number().int(),
  endLine: z.number().int(),
});

const grepQuerySchema = z.object({
  pattern: z.string(),
  pathGlobs: z.array(z.string()).optional(),
  maxResults: z.number().int().positive().optional(),
});

/** Every call the worker can make, discriminated on `op`. */
export const rpcRequestSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('index'), args: z.object({}).default({}) }),
  z.object({ op: z.literal('impact'), args: impactQuerySchema }),
  z.object({ op: z.literal('detectChanges'), args: z.object({ baseRef: z.string().min(1) }) }),
  z.object({ op: z.literal('symbolContext'), args: impactQuerySchema }),
  z.object({
    op: z.literal('trace'),
    args: z.object({ from: impactQuerySchema, to: impactQuerySchema }),
  }),
  z.object({ op: z.literal('search'), args: z.object({ query: z.string() }) }),
  z.object({
    op: z.literal('readFile'),
    args: z.object({ path: z.string().min(1), range: readRangeSchema.optional() }),
  }),
  z.object({ op: z.literal('grep'), args: grepQuerySchema }),
  z.object({
    op: z.literal('readFileAt'),
    args: z.object({ ref: z.string().min(1), path: z.string().min(1) }),
  }),
]);
export type RpcRequest = z.infer<typeof rpcRequestSchema>;
export type RpcOp = RpcRequest['op'];

/**
 * `ImpactResult` is declared as an interface in `@repo/core` (no schema), so it
 * is validated here against that interface rather than re-declaring the type.
 */
const impactResultSchema: z.ZodType<ImpactResult> = z.object({
  target: graphSymbolSchema,
  direction: z.enum(['upstream', 'downstream']),
  impacted: z.array(impactedSymbolSchema),
  risk: z.enum(['LOW', 'MEDIUM', 'HIGH']),
  epistemic: z.enum(['EXACT', 'APPROXIMATE', 'UNKNOWN']),
  boundaries: z.array(z.string()),
});

const grepHitSchema = z.object({ path: z.string(), line: z.number(), text: z.string() });

/** The result schema for each op — what the worker validates a response against. */
export const rpcResultSchemas = {
  index: z.null(),
  impact: impactResultSchema,
  detectChanges: changedSymbolsResultSchema,
  symbolContext: symbolContextResultSchema,
  trace: traceResultSchema,
  search: symbolSearchResultSchema,
  readFile: z.string(),
  grep: z.array(grepHitSchema),
  readFileAt: z.string().nullable(),
} satisfies Record<RpcOp, z.ZodTypeAny>;

export type RpcResult<O extends RpcOp> = z.infer<(typeof rpcResultSchemas)[O]>;
export type RpcArgs<O extends RpcOp> = Extract<RpcRequest, { op: O }>['args'];

/** The response envelope. `error` is a message only — never a stack. */
export const rpcResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), result: z.unknown() }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);
export type RpcResponse = z.infer<typeof rpcResponseSchema>;

/** Header carrying the per-sandbox bearer secret the server checks on every call. */
export const RPC_AUTH_HEADER = 'authorization';
/** The single RPC path; `GET /health` answers readiness without auth-gated work. */
export const RPC_PATH = '/rpc';
export const HEALTH_PATH = '/health';

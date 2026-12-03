/**
 * Entry point of the in-sandbox review server. Bundled by
 * `scripts/build-sandbox-server.mjs` into `dist/sandbox-server.mjs`, uploaded
 * into the E2B sandbox per review, and started in the background by
 * `e2b-workspace.ts`.
 *
 * It wires the SAME `SdkCodeGraph` and `FsWorkspaceReader` the local backend
 * uses over the checkout at `TENTLY_REPO_DIR`, and serves them on
 * `TENTLY_RPC_PORT` behind the `TENTLY_RPC_TOKEN` bearer secret. Configuration
 * arrives as env vars scoped to this one process, never written to disk.
 */
import { SdkCodeGraph } from '@repo/codegraph/sdk';
import { FsWorkspaceReader } from '../workspace/fs-workspace-reader.js';
import { createRpcServer } from './rpc-server.js';

function requireEnv(key: string): string {
  const value = process.env[key];
  if (!value) {
    console.error(`sandbox server: missing ${key}`);
    process.exit(2);
  }
  return value;
}

const repoDir = requireEnv('TENTLY_REPO_DIR');
const token = requireEnv('TENTLY_RPC_TOKEN');
const port = Number(requireEnv('TENTLY_RPC_PORT'));

const graph = new SdkCodeGraph({ cwd: repoDir });
const server = createRpcServer({
  token,
  targets: { graph, workspace: new FsWorkspaceReader(repoDir) },
});

server.listen(port, '0.0.0.0', () => {
  console.log(`sandbox server: listening on ${port}`);
});

const shutdown = () => {
  server.close();
  void Promise.resolve(graph.close()).finally(() => process.exit(0));
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

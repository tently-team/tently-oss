// `pnpm --filter @repo/web dev`: start `next dev`, taking local overrides from the repo-root
// `.env` — `WEB_PORT` (default 3000) and any `NEXT_PUBLIC_*` (e.g. NEXT_PUBLIC_API_URL when
// the API isn't on :3001). Only those keys are read: the root .env also holds server secrets,
// which the web app must never see. Values already set in the shell win.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rootEnv = path.resolve(webDir, '../../.env');
const file = existsSync(rootEnv) ? parseEnv(readFileSync(rootEnv, 'utf8')) : {};
const picked = Object.fromEntries(
  Object.entries(file).filter(([k]) => k === 'WEB_PORT' || k.startsWith('NEXT_PUBLIC_')),
);
const env = { ...picked, ...process.env, WATCHPACK_POLLING: 'true' };
const port = env.WEB_PORT || '3000';

const next = createRequire(path.join(webDir, 'package.json')).resolve('next/dist/bin/next');
const child = spawn(process.execPath, [next, 'dev', '-p', port, ...process.argv.slice(2)], {
  cwd: webDir,
  env,
  stdio: 'inherit',
});
child.on('exit', (code, signal) =>
  signal ? process.kill(process.pid, signal) : process.exit(code ?? 0),
);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));

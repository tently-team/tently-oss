import { z } from 'zod';

/**
 * Environment configuration, validated with zod at startup. A bad env fails
 * fast with a readable error rather than surfacing as a runtime null later.
 * GitHub OAuth vars are optional so the server still boots for health/OpenAPI
 * work without credentials; the auth routes report a clear 503 if unset.
 */
/** Development-only session secret; `loadConfig` refuses it when NODE_ENV=production. */
export const DEV_SESSION_SECRET = 'dev-session-secret-change-me-please-32b';

const configSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  // Pino log level. `info` is a sensible default; drop to `debug`/`trace` when
  // chasing a bug, or raise to `warn` to quiet a noisy environment.
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  API_PORT: z.coerce.number().int().positive().default(3001),
  API_HOST: z.string().default('0.0.0.0'),
  // Set to 1 only when every connection comes through the single trusted proxy.
  // Direct deployments ignore forwarded headers by default.
  API_TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(0),
  SESSION_SECRET: z
    .string()
    .min(32, 'SESSION_SECRET must be at least 32 characters')
    .default(DEV_SESSION_SECRET),
  DATABASE_URL: z.string().optional(),
  // Session-mode (or direct) Postgres connection, used ONLY by the SSE
  // index-status stream, whose dedicated client runs `LISTEN index_status`.
  // LISTEN/NOTIFY needs a connection pinned to one backend, which a
  // transaction-mode pooler (Supabase :6543) never gives — notifications are
  // silently never delivered there. Falls back to DATABASE_URL, which is
  // correct for a direct Postgres (local dev) where the two are the same.
  DATABASE_URL_SESSION: z.string().optional(),

  GITHUB_OAUTH_CLIENT_ID: z.string().optional(),
  GITHUB_OAUTH_CLIENT_SECRET: z.string().optional(),
  GITHUB_OAUTH_CALLBACK_URL: z
    .string()
    .url()
    .default('http://localhost:3001/v1/auth/github/callback'),

  // GitHub App (webhook receiver). Optional so the server still boots without
  // them; the webhook route reports 503 when the webhook secret is unset.
  GITHUB_APP_ID: z.string().optional(),
  GITHUB_APP_PRIVATE_KEY: z.string().optional(),
  GITHUB_WEBHOOK_SECRET: z.string().optional(),

  // --- Web security / transport hardening ----------------------------------
  // The dashboard (apps/web) browser origin, allowed by CORS (with credentials)
  // and by the CSRF Origin/Referer check. Never widened to `*` — credentialed
  // CORS forbids a wildcard.
  // Default is the Next.js dev origin of apps/web (the API itself is :3001).
  WEB_ORIGIN: z.string().url().default('http://localhost:3000'),

  // Email delivery (Resend). Both must be set to send real invite emails;
  // otherwise the app uses a no-op sender that logs the accept link. RESEND_FROM
  // is the verified sender, e.g. "Tently <invites@example.com>".
  RESEND_API_KEY: z.string().optional(),
  RESEND_FROM: z.string().optional(),

  // Bring-your-own-key: base64 of 32 random bytes (`openssl rand -base64 32`),
  // the AES-256-GCM key workspace OpenRouter keys are encrypted under at rest.
  // Must match the worker's value. Unset → the BYOK endpoints return 503 and every
  // workspace uses the platform OPENROUTER_API_KEY.
  LLM_KEY_ENCRYPTION_KEY: z.string().optional(),

  // Whether the Usage page shows what reviews cost (all-in: model + review
  // sandbox). `all` (default): every workspace. `none`: nobody —
  // cost fields are nulled server-side. Cost is recorded either way.
  USAGE_COST_VISIBILITY: z.enum(['all', 'none']).default('all'),

  // Rate limiting. In-memory, per-instance (see security.ts). All safe local
  // defaults; nothing hard-fails when unset.
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(300),
  // Invite creation is a tighter, org-keyed cap (each email invite sends mail to
  // an arbitrary address, so this bounds the outbound-email/spam surface).
  INVITE_RATE_MAX: z.coerce.number().int().positive().default(20),
  INVITE_RATE_WINDOW_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(60 * 60 * 1000),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  /** Tighter cap on the unauthenticated webhook receiver (keyed by IP). */
  RATE_LIMIT_WEBHOOK_MAX: z.coerce.number().int().positive().default(120),
  /** Tighter cap on the API-key decision search (keyed by API key). */
  RATE_LIMIT_SEARCH_MAX: z.coerce.number().int().positive().default(60),
  /** Tighter cap on the OAuth start/callback (keyed by IP). */
  RATE_LIMIT_AUTH_MAX: z.coerce.number().int().positive().default(20),

  // Body-size limits (bytes). Conservative global cap; explicit per-route caps
  // for the webhook (larger — GitHub payloads) and search (smaller).
  BODY_LIMIT_BYTES: z.coerce.number().int().positive().default(1_048_576), // 1 MiB
  WEBHOOK_BODY_LIMIT_BYTES: z.coerce.number().int().positive().default(5_242_880), // 5 MiB
  SEARCH_BODY_LIMIT_BYTES: z.coerce.number().int().positive().default(65_536), // 64 KiB
});

export type Config = z.infer<typeof configSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  // The dev default is public (it is in this file), so anyone could forge a session
  // cookie with it. Fail closed rather than boot a production instance on it.
  if (parsed.data.NODE_ENV === 'production' && parsed.data.SESSION_SECRET === DEV_SESSION_SECRET) {
    throw new Error(
      'Invalid environment configuration:\n  - SESSION_SECRET: set a random value of at least 32 characters in production',
    );
  }
  return parsed.data;
}

/**
 * Origins trusted by CORS and the CSRF Origin/Referer check. A single-element
 * list today (the dashboard); the extra indirection keeps call sites stable if
 * this grows to a configured allowlist.
 */
export function allowedOrigins(config: Config): string[] {
  return [config.WEB_ORIGIN];
}

/** Whether GitHub OAuth is fully configured. Auth routes 503 when false. */
export function isGithubOauthConfigured(config: Config): boolean {
  return Boolean(config.GITHUB_OAUTH_CLIENT_ID && config.GITHUB_OAUTH_CLIENT_SECRET);
}

/**
 * Whether the GitHub App webhook receiver is configured. Only the webhook
 * secret is strictly required to verify signatures; the app id / private key
 * are needed later (by the worker) to mint installation tokens. The webhook
 * route 503s when this is false.
 */
export function isGithubWebhookConfigured(config: Config): boolean {
  return Boolean(config.GITHUB_WEBHOOK_SECRET);
}

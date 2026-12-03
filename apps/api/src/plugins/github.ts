import { type GitHubApp, createGitHubApp } from '@repo/github';
import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import type { Config } from '../config.js';

declare module 'fastify' {
  interface FastifyInstance {
    /** The GitHub App, present only when GITHUB_APP_* env is configured. */
    githubApp: GitHubApp | null;
  }
}

/**
 * Wires the GitHub App onto the app so dashboard routes can list the repos the
 * App is installed on. Requires the App id, private key, and webhook secret;
 * when any is missing, `githubApp` is null and onboarding routes report a clear
 * 503. The private key may carry literal `\n` (single-line env var) which we
 * restore, mirroring `loadGitHubConfig`.
 *
 * Tests inject a fake `GitHubApp` through the `override` seam.
 */
export const githubPlugin = fp(
  async (app: FastifyInstance, opts: { config: Config; override?: GitHubApp | null }) => {
    if (opts.override !== undefined) {
      app.decorate('githubApp', opts.override);
      return;
    }

    const { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, GITHUB_WEBHOOK_SECRET } = opts.config;
    if (!GITHUB_APP_ID || !GITHUB_APP_PRIVATE_KEY || !GITHUB_WEBHOOK_SECRET) {
      app.decorate('githubApp', null);
      app.log.warn('GitHub App not configured — /v1/github/repos will return 503.');
      return;
    }

    const githubApp = createGitHubApp({
      appId: GITHUB_APP_ID,
      privateKey: GITHUB_APP_PRIVATE_KEY.replace(/\\n/g, '\n'),
      webhookSecret: GITHUB_WEBHOOK_SECRET,
    });
    app.decorate('githubApp', githubApp);
  },
  { name: 'github' },
);

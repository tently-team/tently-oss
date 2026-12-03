export interface InstallNotice {
  tone: 'success' | 'info' | 'error';
  title: string;
  description: string;
}

const plural = (n: number) => (n === 1 ? 'repository' : 'repositories');

/**
 * What GitHub's install / repo-change round trip did, from the query string the
 * API's setup callback redirects to `/repos` with (`installed`, `indexing`,
 * `install`, `error`). Null when the URL carries none of them.
 */
export function installNotice(params: URLSearchParams): InstallNotice | null {
  if (params.get('install') === 'requested') {
    return {
      tone: 'info',
      title: 'Install requested',
      description:
        'An owner of that GitHub account needs to approve the Tently app. Its repositories show up here once they do.',
    };
  }
  if (params.get('error') === 'installation_not_accessible') {
    return {
      tone: 'error',
      title: 'No repositories connected',
      description:
        'Tently connects only repositories you can push to on GitHub, and you can’t push to any of the new ones in that installation. Someone with write access can connect them.',
    };
  }
  if (params.get('error') === 'setup_failed') {
    const added = Number(params.get('installed') ?? 0);
    return {
      tone: 'error',
      title: 'Connecting repositories didn’t finish',
      description: `GitHub or Tently had a problem${
        added > 0 ? ` after ${added} ${plural(added)} were added` : ''
      }. Open “Add or configure repositories” and save on GitHub again to finish.`,
    };
  }
  const installed = params.get('installed');
  if (installed === null) return null;
  const added = Number(installed);
  if (!Number.isFinite(added) || added <= 0) {
    return {
      tone: 'info',
      title: 'No new repositories',
      description: 'Every repository Tently can see is already connected.',
    };
  }
  const indexing = Number(params.get('indexing') ?? installed);
  const description =
    !Number.isFinite(indexing) || indexing <= 0
      ? 'They’re reviewed only when someone comments @tently review, and each one is indexed on its first mention. Use “Review mode” to change all of them at once.'
      : indexing < added
        ? `${indexing} are indexing now, a few at a time; the rest are indexed on their first @tently mention.`
        : 'Indexing now — a few at a time, so GitHub’s rate limits aren’t hit.';
  return { tone: 'success', title: `Added ${added} ${plural(added)}`, description };
}

// ── A pending install request ────────────────────────────────────────────────
// Someone who can't install the App on a GitHub account requested it: nothing
// arrives until an owner of that account approves. The /repos notice stays up
// until then — remembered per browser (a convenience: storage may be off),
// cleared once the workspace's repositories change.

const REQUEST_KEY = 'tently:install-requested';

/** The workspace's repositories, reduced to a short string that changes when they do. */
export function repoSetSignature(repoIds: readonly string[]): string {
  let hash = 5381;
  for (const id of [...repoIds].sort()) {
    for (let i = 0; i < id.length; i++) hash = ((hash << 5) + hash + id.charCodeAt(i)) | 0;
  }
  return `${repoIds.length}:${(hash >>> 0).toString(36)}`;
}

export interface InstallRequest {
  /** When it was requested (ms since epoch). */
  at: number;
  /** `repoSetSignature` of the repositories at the time. */
  repos: string;
}

/** Remember an install request made now, with the repositories there were then. */
export function rememberInstallRequest(repoIds: readonly string[], now = Date.now()): void {
  try {
    const request: InstallRequest = { at: now, repos: repoSetSignature(repoIds) };
    window.localStorage.setItem(REQUEST_KEY, JSON.stringify(request));
  } catch {}
}

/** Forget it (dismissed, or the repositories arrived). */
export function forgetInstallRequest(): void {
  try {
    window.localStorage.removeItem(REQUEST_KEY);
  } catch {}
}

/**
 * The install request still waiting, or null: none was made, or the
 * repositories have changed since (an owner approved it), which forgets it.
 */
export function pendingInstallRequest(repoIds: readonly string[]): InstallRequest | null {
  let request: InstallRequest | null = null;
  try {
    const raw = window.localStorage.getItem(REQUEST_KEY);
    const parsed = raw ? (JSON.parse(raw) as Partial<InstallRequest>) : null;
    if (parsed && typeof parsed.at === 'number' && typeof parsed.repos === 'string') {
      request = { at: parsed.at, repos: parsed.repos };
    }
  } catch {
    return null;
  }
  if (!request) return null;
  if (request.repos !== repoSetSignature(repoIds)) {
    forgetInstallRequest();
    return null;
  }
  return request;
}

/**
 * Dashboard links posted on GitHub (failure copy) carry the workspace they're
 * about as `?ws=<orgId>`: someone signed into another workspace lands in the
 * right one (the dashboard switches if they're a member) instead of on a page
 * about a different workspace.
 */
export function inWorkspace(url: string | undefined, orgId: string): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    u.searchParams.set('ws', orgId);
    return u.toString();
  } catch {
    return url;
  }
}

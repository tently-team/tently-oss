/**
 * The words a user sees when something fails. Toasts and empty states render an
 * `ApiError`'s message, so it must always be copy, never a status name
 * ("Internal Server Error"), a browser string ("Failed to fetch") or blank.
 */

/** A request that never got a response (offline, DNS, CORS, the API down). */
export const NETWORK_ERROR_MESSAGE = "Couldn't reach Tently. Check your connection and try again.";

/** Copy for a failed response when its body carries none. */
export function fallbackMessage(status: number): string {
  if (status === 401) return 'Your session has expired. Sign in again.';
  if (status === 403) return "You don't have permission to do that.";
  if (status === 404) return "That couldn't be found. It may have been removed.";
  if (status === 429) return 'Too many requests. Wait a moment and try again.';
  if (status >= 500) return 'Something went wrong on our side. Try again in a moment.';
  return 'That request failed. Try again.';
}

/**
 * The message to show for a failed response. Routes reply `{ error: '<copy>' }`;
 * the API's global error handler replies `{ error: '<status name>', message:
 * '<copy>' }` — so `message` wins when present, then `error`, then a fallback.
 */
export function apiErrorMessage(status: number, body: unknown): string {
  if (body !== null && typeof body === 'object') {
    const { message, error } = body as { message?: unknown; error?: unknown };
    if (typeof message === 'string' && message.trim()) return message;
    if (typeof error === 'string' && error.trim()) return error;
  }
  return fallbackMessage(status);
}

/** The "Indexing failed" toast body. The cause stays server-side (the worker's logs, Sentry). */
export function indexFailedDescription(fullName: string | undefined): string {
  const what = fullName ?? 'This repository';
  return `${what} couldn't be indexed. Retry it from Repositories; if it keeps failing, the worker's logs have the cause.`;
}

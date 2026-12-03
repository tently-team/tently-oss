'use client';

import './globals.css';

/**
 * The last resort: something threw above every other error boundary — the root
 * layout or the console chrome (sidebar, top bar, banners), which the (app)
 * group's error.tsx sits below. It replaces the whole document, so it brings its
 * own <html> and keeps to plain markup (the providers may be what broke).
 */
export default function GlobalError({
  reset,
}: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <html lang="en" className="dark">
      <body className="flex min-h-dvh items-center justify-center bg-background px-6 font-sans text-foreground antialiased">
        <main className="w-full max-w-md rounded-xl border border-border bg-surface px-6 py-10 text-center">
          <h1 className="text-base font-semibold">Tently couldn’t load</h1>
          <p className="mx-auto mt-2 max-w-sm text-[13px] leading-relaxed text-muted-foreground">
            Something went wrong. Try again; if it keeps happening, the browser console has the
            details.
          </p>
          <div className="mt-5 flex justify-center gap-2">
            <button
              type="button"
              onClick={reset}
              className="h-8 rounded-md bg-foreground px-3 text-[13px] font-medium text-background"
            >
              Try again
            </button>
            <a
              href="/overview"
              className="inline-flex h-8 items-center rounded-md border border-border px-3 text-[13px]"
            >
              Go to overview
            </a>
          </div>
        </main>
      </body>
    </html>
  );
}

# @repo/email

Email templates (**React Email**) and the **Resend-backed `EmailSender`** — the
concrete impl of core's `EmailSender` port. One place for every outbound email —
today that is the workspace invite.

## Why this shape

- The **port** (`EmailSender`, `InviteEmail`, `NoopEmailSender`) lives in `@repo/core`
  (zero I/O). This package provides the **implementation** + the **templates**, the
  same way `@repo/llm` implements core's LLM port. `apps/api` depends on the port and
  gets the impl injected by its email plugin — it never imports Resend directly.
- **React Email** renders email-client-safe HTML (inline styles, table layout) from
  React components, so Outlook/Gmail/dark-mode quirks are handled for us, and every
  email shares one brand `<Layout>`.

## Layout

- `components/layout.tsx` — the shared brand shell (header, footer, container). Every
  template wraps its content in `<Layout preview=…>`.
- `templates/` — one component per email: `invite.tsx` (workspace invite). Add new
  templates here.
- `render.tsx` — `renderInvite`: a template + props → an HTML string (via
  `@react-email/render`).
- `sender.ts` — `ResendEmailSender` (renders a template, POSTs to Resend's REST API
  with `fetch`, no SDK) + `buildEmailSender({ apiKey, from }, log)`: Resend when both
  are set, else `NoopEmailSender` (logs the accept link so links stay recoverable in
  dev). The app is always usable without email keys — the invite is created either way.

## Config

Set `RESEND_API_KEY` + `RESEND_FROM` (a verified sender) in the API to send real invite
emails. Without them, `buildEmailSender` returns the no-op sender.

## Run & test

```sh
pnpm --filter @repo/email build       # tsc
pnpm --filter @repo/email test        # vitest: templates render with their props
npx react-email dev                   # (optional) live-preview templates in the browser
```

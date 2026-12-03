# Self-hosting Tently

This guide runs the whole stack on one machine with Docker Compose: Postgres (with
pgvector), the API, the worker, the dashboard, and Caddy in front for automatic HTTPS.
Everything is built from your checkout, and every workspace on your instance is
unlimited.

## What you need

- A Linux machine with Docker Engine and Docker Compose 2.20 or newer. 2 vCPUs and 4 GB
  of RAM is a comfortable minimum; the worker builds a code graph for every review, so give
  it more for large repositories.
- Ports 80 and 443 open to the internet. GitHub must reach your webhook URL.
- Two DNS records pointing at the machine, both subdomains of one domain, for example
  `tently.example.com` (dashboard) and `api.tently.example.com` (API).
- An [OpenRouter](https://openrouter.ai) API key. Reviews and mining call Anthropic
  models through OpenRouter; you pay OpenRouter directly for what you use, and the
  dashboard shows the cost of every review.

Below, `<WEB_DOMAIN>` and `<API_DOMAIN>` stand for your two hostnames.

## 1. Create a GitHub OAuth app (sign-in)

github.com → Settings → Developer settings → **OAuth Apps** → New OAuth App:

| Field | Value |
| --- | --- |
| Homepage URL | `https://<WEB_DOMAIN>` |
| Authorization callback URL | `https://<API_DOMAIN>/v1/auth/github/callback` |

Keep the **Client ID** and generate a **Client secret**.

## 2. Create a GitHub App (reviews)

github.com → Settings → Developer settings → **GitHub Apps** → New GitHub App. To
install it on an organization's repositories, create it under that organization.

| Field | Value |
| --- | --- |
| Homepage URL | `https://<WEB_DOMAIN>` |
| Setup URL (post installation) | `https://<API_DOMAIN>/v1/github/setup` — tick **Redirect on update** |
| Webhook URL | `https://<API_DOMAIN>/webhooks/github` |
| Webhook secret | a random string (`openssl rand -hex 32`); you need it again in step 3 |

**Repository permissions**

| Permission | Access | Why |
| --- | --- | --- |
| Checks | Read and write | the review's Check Run |
| Contents | Read-only | clone the repository, read docs for decision mining |
| Issues | Read-only | required for GitHub to deliver *Issue comment* events (`@tently …` mentions) |
| Metadata | Read-only | mandatory; also the commenter permission check |
| Pull requests | Read and write | read pull requests, post review comments and replies |

**Subscribe to events:** Pull request, Pull request review comment, Issue comment.

Create the app, note its **App ID**, and generate a **private key** (a `.pem` file).

## 3. Configure

```sh
git clone https://github.com/tently-team/tently-oss.git tently
cd tently/selfhost
cp .env.example .env
cp tently.env.example tently.env
```

`selfhost/.env` is read by Docker Compose only: your two domains, the Let's Encrypt email,
and two database passwords. `selfhost/tently.env` holds the app's settings: the session
secret, both GitHub apps, and your OpenRouter key. Each file explains its fields. The two
are kept apart on purpose: the API and worker never see the database owner's password.

To put the private key on one line:

```sh
awk 'NF {sub(/\r/, ""); printf "%s\\n", $0}' your-app.private-key.pem
```

## 4. Start

```sh
docker compose up -d --build
docker compose ps        # migrate exits 0; the others turn healthy
```

On every start, the one-shot `migrate` service applies any pending database migrations
as the owner role and sets the app role's password, then exits; the API and worker start
after it succeeds. Caddy obtains certificates on the first request to each domain.

## 5. First run

1. Open `https://<WEB_DOMAIN>` and sign in with GitHub.
2. Install your GitHub App on the repositories you want reviewed; GitHub sends you back to
   the dashboard.
3. Turn repositories on. Each one is indexed: decisions are mined from its docs and recent
   merged pull requests. Review them under **Decisions**.
4. Open a pull request. Tently posts a Check Run and, when it finds something, inline
   comments.

For the write-time gate, create an API key in the dashboard and follow the
[`@tently/mcp`](https://github.com/tently-team/tently-mcp) README, pointing it at
`https://<API_DOMAIN>`.

## Upgrading

```sh
git pull
cd selfhost && docker compose up -d --build
```

Migrations run on start. Each migration is written to work with the previous version
still running, so a rolling restart is safe.

## Backups

All state lives in Postgres. Back it up with `pg_dump`, for example nightly:

```sh
docker compose exec -T postgres pg_dump -U tently -Fc tently > tently-$(date +%F).dump
```

Repository source code is never stored. Reviews clone into a temporary directory that is
deleted afterwards.

## Security notes

- **Review sandbox.** `REVIEW_SANDBOX=local` (the default) clones repositories into the
  worker container's temp directory. That is fine when everyone on the instance trusts
  each other, such as one company. If unrelated teams share your instance, use
  `REVIEW_SANDBOX=e2b` with an [E2B](https://e2b.dev) API key: each review then runs in a
  disposable microVM whose network egress is limited to `github.com`.
- **Database roles.** The API and worker connect as `tently_app`, which cannot bypass
  row-level security, so one workspace's data stays invisible to another even if a query
  forgets its filter. Never point them at the owner role.
- Postgres is not published outside the compose network. Keep it that way.
- Rotate `SESSION_SECRET` to sign everyone out. Rotate the GitHub App private key and
  webhook secret from GitHub's settings.

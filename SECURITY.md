# Security policy

## Reporting a vulnerability

Please report security issues **privately**. Do not open a public issue, pull request or
discussion.

- **Preferred:** GitHub private vulnerability reporting — the **Security** tab of this
  repository → **Report a vulnerability**.
- **Email:** info@tently.dev, with "SECURITY" in the subject.

Include what you found, the steps to reproduce it, and the impact you expect. We confirm
receipt within 3 working days, keep you updated while we fix it, and credit you in the
release notes unless you'd rather stay anonymous.

## Scope

In scope: this repository's code, including tenant isolation (row-level security and
org scoping), authentication and sessions, GitHub App token handling, the review
sandboxes, API keys and stored secrets, and prompt injection that leads to data
exposure or actions across tenants.

Out of scope: vulnerabilities in a deployment's own infrastructure or configuration
(for example, running the app as the database owner role, or exposing Postgres to the
internet), denial of service through volume alone, and issues in third-party services.

## Supported versions

Security fixes go into the latest release on `main`. Self-hosted instances should track
it.

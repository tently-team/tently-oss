import {
  decisions as acmeDecisions,
  findings as acmeFindings,
  repos as acmeRepos,
} from './mock-data';
import type { Decision, Finding, Repo } from './types';

/**
 * Per-workspace demo datasets, so switching demo workspaces shows a different
 * story rather than the same seed twice:
 *  - Acme Inc ('demo')            — this monorepo's own dev-tooling decisions.
 *  - External Audits ('demo-viewer-ws') — a security/compliance audit shop looking
 *    at client codebases (different repos, findings, and decisions).
 * Repo ids are referenced by the workspace's own decisions/findings, so drilling
 * into a repo stays coherent.
 */

export interface DemoDataset {
  repos: Repo[];
  decisions: Decision[];
  findings: Finding[];
}

// ── External Audits ──────────────────────────────────────────────────────────

const auditRepos: Repo[] = [
  {
    id: 'ea_payments',
    name: 'payments-service',
    fullName: 'acme-corp/payments-service',
    defaultBranch: 'main',
    indexState: 'READY',
    enabled: true,
    lastIndexedSha: '3f9ac21',
    indexUpdatedAt: new Date(Date.now() - 1 * 86_400_000).toISOString(),
    prMiningLimit: 200,
    reviewBranchMode: 'default_only',
    reviewBranchPatterns: [],
    reviewTriggerMode: 'on_open_and_commit',
    reviewCheckMode: 'advisory',
    reviewDependencyPrs: false,
    services: [
      {
        key: 'http-api',
        label: 'HTTP & Webhooks',
        description: 'Request handlers and inbound webhook processing',
        globs: ['src/http/**', 'src/webhooks/**'],
      },
      {
        key: 'auth',
        label: 'Auth & Keys',
        description: 'Authentication and API-key handling',
        globs: ['src/auth/**'],
      },
    ],
  },
  {
    id: 'ea_identity',
    name: 'identity-provider',
    fullName: 'globex/identity-provider',
    defaultBranch: 'main',
    indexState: 'READY',
    enabled: true,
    lastIndexedSha: 'be7712d',
    indexUpdatedAt: new Date(Date.now() - 4 * 86_400_000).toISOString(),
    prMiningLimit: 100,
    reviewBranchMode: 'default_only',
    reviewBranchPatterns: [],
    reviewTriggerMode: 'on_open_and_commit',
    reviewCheckMode: 'advisory',
    reviewDependencyPrs: false,
    services: [],
  },
  {
    id: 'ea_ledger',
    name: 'ledger-core',
    fullName: 'initech/ledger-core',
    defaultBranch: 'main',
    indexState: 'INDEXING',
    enabled: true,
    prMiningLimit: 500,
    reviewBranchMode: 'default_only',
    reviewBranchPatterns: [],
    reviewTriggerMode: 'on_open_and_commit',
    reviewCheckMode: 'advisory',
    reviewDependencyPrs: false,
    services: [],
  },
];

const auditDecisions: Decision[] = [
  {
    id: 'dec_ea01',
    repoId: 'ea_payments',
    repo: 'payments-service',
    title: 'PII and secrets must never reach application logs',
    rationale:
      'Cardholder data, tokens, and API keys must be redacted before any log sink. A single logged PAN is a PCI-DSS reportable incident. Redaction happens at the logger boundary, not per call site.',
    tier: 'EXPLICIT',
    status: 'ACTIVE',
    enforcement: 'BLOCKING',
    scope: { includePaths: ['src/**'], excludePaths: ['src/logging/redact.ts'], modules: [] },
    exemplars: [{ path: 'src/logging/redact.ts', note: 'Central redaction filter for all sinks' }],
    provenance: [
      { kind: 'RULES_FILE', ref: 'SECURITY.md', label: 'SECURITY.md — Logging policy' },
      {
        kind: 'INFERENCE',
        label: 'Log sites routed through the redactor',
        statistic: { conforming: 63, total: 64, note: 'One debug path logs a raw request' },
      },
    ],
    signals: {
      confidence: 0.95,
      reinforcement: 7,
      halfLifeDays: 240,
      acceptRate: 0.9,
    },
    version: 1,
    createdAt: '2026-03-20T09:00:00.000Z',
    updatedAt: '2026-07-08T09:00:00.000Z',
  },
  {
    id: 'dec_ea02',
    repoId: 'ea_identity',
    repo: 'identity-provider',
    title: 'Validate every external input at the boundary with a schema',
    rationale:
      'All request/webhook payloads are parsed with a schema at the edge; downstream code trusts typed values. Ad-hoc casting past the boundary is how injection and mass-assignment bugs get in.',
    tier: 'MINED',
    status: 'ACTIVE',
    enforcement: 'BLOCKING',
    scope: { includePaths: ['src/http/**', 'src/webhooks/**'], excludePaths: [], modules: [] },
    exemplars: [{ path: 'src/http/validate.ts', symbol: 'parseBody' }],
    provenance: [
      { kind: 'PR', ref: '#312', label: 'Add schema validation to the auth endpoints' },
      {
        kind: 'INFERENCE',
        label: 'Handlers validating at the edge',
        statistic: { conforming: 28, total: 31, note: '3 legacy handlers cast directly' },
      },
    ],
    signals: {
      confidence: 0.87,
      reinforcement: 4,
      halfLifeDays: 200,
      acceptRate: 0.83,
    },
    version: 1,
    createdAt: '2026-04-11T09:00:00.000Z',
    updatedAt: '2026-07-05T09:00:00.000Z',
  },
  {
    id: 'dec_ea03',
    repoId: 'ea_identity',
    repo: 'identity-provider',
    title: 'Rotate token-signing keys on every release',
    rationale:
      'Signing keys are rotated with a grace window each deploy so a leaked key has a bounded lifetime. Proposed after an audit found an 11-month-old signing key still active in production.',
    tier: 'PROPOSED',
    status: 'PROPOSED',
    enforcement: 'ADVISORY',
    scope: { includePaths: ['src/auth/keys/**'], excludePaths: [], modules: [] },
    exemplars: [],
    provenance: [{ kind: 'SESSION', label: 'Q2 security audit findings review' }],
    signals: {
      confidence: 0.6,
      reinforcement: 0,
      halfLifeDays: 150,
      acceptRate: null,
    },
    version: 1,
    createdAt: '2026-07-10T09:00:00.000Z',
    updatedAt: '2026-07-10T09:00:00.000Z',
  },
];

const auditFindings: Finding[] = [
  {
    id: 'find_ea01',
    repoId: 'ea_payments',
    repo: 'payments-service',
    prNumber: 431,
    prTitle: 'Wire up the new settlement provider',
    author: 'contractor-27',
    commitSha: '9d21ac0',
    category: 'REGRESSION',
    severity: 'CRITICAL',
    confidence: 0.93,
    title: 'Provider API secret committed to config/settlement.yaml',
    body: 'The settlement provider live secret was hard-coded into config/settlement.yaml instead of read from the vault. Secrets in the repo are a PCI finding and the key must be rotated. Move it to the secret store and scrub git history.',
    location: { path: 'config/settlement.yaml', line: 18 },
    impactedSymbolUids: [],
    state: 'POSTED',
    feedback: null,
    createdAt: '2026-07-11T14:00:00.000Z',
  },
  {
    id: 'find_ea02',
    repoId: 'ea_ledger',
    repo: 'ledger-core',
    prNumber: 96,
    prTitle: 'Add monthly revenue report',
    author: 'dave',
    commitSha: 'c3380fa',
    category: 'REGRESSION',
    severity: 'HIGH',
    confidence: 0.88,
    title: 'Raw string interpolation builds the report SQL (injection)',
    body: 'The report query concatenates the caller-supplied `orgId` and date range directly into SQL. This is an injection vector; use parameterised queries. The boundary-validation decision would also have caught the untyped input.',
    location: { path: 'src/reports/revenue.ts', line: 54 },
    decisionId: 'dec_ea02',
    impactedSymbolUids: [],
    state: 'POSTED',
    feedback: null,
    createdAt: '2026-07-09T11:00:00.000Z',
  },
];

// ── Datasets by workspace ────────────────────────────────────────────────────

const ACME: DemoDataset = { repos: acmeRepos, decisions: acmeDecisions, findings: acmeFindings };
const EXTERNAL: DemoDataset = {
  repos: auditRepos,
  decisions: auditDecisions,
  findings: auditFindings,
};

/** The demo dataset for the active workspace (defaults to Acme). */
export function demoDataFor(orgId: string | undefined): DemoDataset {
  return orgId === 'demo-viewer-ws' ? EXTERNAL : ACME;
}

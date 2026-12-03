/**
 * @repo/core
 *
 * Domain model, scoring, bundle compiler, and the interfaces the outer layers
 * implement. Zero I/O: everything here is pure types and logic.
 */
export const PACKAGE_NAME = '@repo/core';

export * from './tenancy/types.js';
export * from './tenancy/repositories.js';
export * from './tenancy/branch-targeting.js';
export * from './tenancy/review-trigger.js';
export * from './tenancy/review-check.js';
export * from './tenancy/dependency-prs.js';
export * from './tenancy/repo-settings.js';
export * from './llm/types.js';
export * from './llm/pricing.js';
export * from './llm/org-key.js';
export * from './jobs/types.js';
export * from './jobs/payloads.js';
export * from './decision/schema.js';
export * from './decision/sources.js';
export * from './decision/defaults.js';
export * from './decision/mining.js';
export * from './decision/dedupe.js';
export * from './decision/repository.js';
export * from './decision/history.js';
export * from './repo/services.js';
export * from './repo/index-status.js';
export * from './prompt/untrusted.js';
export * from './codegraph/types.js';
export * from './reviewer/ports.js';
export * from './reviewer/context-budget.js';
export * from './reviewer/evidence-gate.js';
export * from './reviewer/summary.js';
export * from './reviewer/preamble.js';
export * from './reviewer/plan.js';
export * from './reviewer/packet.js';
export * from './reviewer/verify.js';
export * from './finding/schema.js';
export * from './finding/repository.js';
export * from './embeddings/types.js';
export * from './indexing/types.js';
export * from './webhook/delivery-store.js';
export * from './email/sender.js';
export * from './usage/schema.js';
export * from './usage/math.js';
export * from './usage/pricing.js';
export * from './audit/schema.js';
export * from './errors/failure.js';

/**
 * List prices for the non-model parts of a review, so a review's cost is
 * all-in: model tokens (`llm/pricing.ts`) + review sandbox compute (here). Pure.
 */

/** E2B usage pricing (e2b.dev/pricing, read 2026-10-11): per vCPU-second. */
export const E2B_VCPU_SECOND_USD = 0.000014;
/** E2B usage pricing (e2b.dev/pricing, read 2026-10-11): per GiB of RAM per second. */
export const E2B_GIB_SECOND_USD = 0.0000045;

/** One review sandbox's lifetime and size, as the E2B workspace reports it on kill. */
export interface SandboxUsage {
  seconds: number;
  cpuCount: number;
  memoryMB: number;
}

/** What a sandbox cost: its lifetime × (vCPUs + GiB of RAM) at E2B's per-second rates. */
export function sandboxCostUsd(usage: SandboxUsage): number {
  const perSecond =
    usage.cpuCount * E2B_VCPU_SECOND_USD + (usage.memoryMB / 1024) * E2B_GIB_SECOND_USD;
  return Math.max(0, usage.seconds) * perSecond;
}

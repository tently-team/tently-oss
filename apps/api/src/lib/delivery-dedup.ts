/**
 * Best-effort in-memory dedup of GitHub webhook deliveries by their
 * `X-GitHub-Delivery` id. GitHub redelivers on timeout/5xx, so the same event
 * can arrive more than once; a duplicate must not re-enqueue jobs.
 *
 * This is per-instance and non-durable — a restart or a second API replica
 * forgets what it has seen. In production the webhook route uses the durable
 * `PgWebhookDeliveryStore` (a `webhook_deliveries` table with a unique index on
 * the delivery id) instead; this remains the fallback for a no-DB boot or a test
 * with fake repositories, where cross-instance durability doesn't apply.
 */
export class DeliveryDedup {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  /** delivery id → expiry epoch ms. Insertion order gives us cheap FIFO eviction. */
  private readonly entries = new Map<string, number>();

  constructor(options: { ttlMs?: number; maxEntries?: number } = {}) {
    this.ttlMs = options.ttlMs ?? 10 * 60 * 1000; // 10 minutes covers GitHub's redelivery window
    this.maxEntries = options.maxEntries ?? 5000;
  }

  /** True if this delivery id was recorded and has not yet expired. */
  seen(id: string, now: number = Date.now()): boolean {
    const expiry = this.entries.get(id);
    if (expiry === undefined) return false;
    if (expiry <= now) {
      this.entries.delete(id);
      return false;
    }
    return true;
  }

  /** Record a delivery id as handled, evicting the oldest entries past the cap. */
  remember(id: string, now: number = Date.now()): void {
    // Refresh position (delete-then-set) so FIFO reflects most-recent handling.
    this.entries.delete(id);
    this.entries.set(id, now + this.ttlMs);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}

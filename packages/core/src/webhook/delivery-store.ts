/**
 * Durable dedup of GitHub webhook deliveries by their `X-GitHub-Delivery` id.
 *
 * GitHub redelivers an event on our timeout/5xx, so the same delivery can arrive
 * more than once — and, unlike the old per-instance in-memory guard, this port is
 * backed by Postgres so dedup survives restarts and holds across replicas.
 *
 * Declared in core, implemented in db. This is **not** tenant data: a delivery id
 * is opaque and arrives before any org scope is known, so the port takes no
 * `orgId` and its backing table carries no `org_id`/RLS — the same infra class as
 * the pg-boss tables, not a tenant table.
 */
export interface WebhookDeliveryStore {
  /** True if this delivery id was already recorded — a redelivery to ignore. */
  seen(deliveryId: string): Promise<boolean>;
  /** Record a delivery id as handled. Idempotent: insert-or-ignore, never throws on a repeat. */
  record(deliveryId: string): Promise<void>;
}

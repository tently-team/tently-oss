import type { WebhookDeliveryStore } from '@repo/core';
import type { DbClient } from '../client.js';

/**
 * Postgres-backed {@link WebhookDeliveryStore}. Durable dedup of GitHub webhook
 * deliveries, so a redelivery is ignored across restarts and replicas (unlike the
 * old per-instance in-memory guard).
 *
 * `webhook_deliveries` is infra, not tenant data — no `org_id`, no RLS — so these
 * queries run unscoped on `client.db`, never through `withOrgScope`. The table is
 * granted to the app role directly in its migration.
 */
export class PgWebhookDeliveryStore implements WebhookDeliveryStore {
  constructor(private readonly client: DbClient) {}

  async seen(deliveryId: string): Promise<boolean> {
    const row = await this.client.db.webhookDelivery.findUnique({
      where: { deliveryId },
      select: { deliveryId: true },
    });
    return row !== null;
  }

  async record(deliveryId: string): Promise<void> {
    // Insert-or-ignore: a concurrent double-delivery can't error the handler.
    await this.client.db.webhookDelivery.createMany({
      data: [{ deliveryId }],
      skipDuplicates: true,
    });
  }
}

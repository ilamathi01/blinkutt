import crypto from 'node:crypto';
import { and, asc, eq, isNull, lte, sql } from 'drizzle-orm';
import { db } from '../../src/db/index.ts';
import { dlqEvents, inboxEvents, outboxEvents } from '../../src/db/schema.ts';
import { coordinator } from './cache-limiter.ts';
import { logEvent } from './logger.ts';
import { metrics } from './metrics.ts';

export type DomainEventType =
  | 'InventoryReserved'
  | 'InventoryReservationExpired'
  | 'InventoryReservationReleased'
  | 'InventoryConfirmed'
  | 'CheckoutStarted'
  | 'PaymentInitiated'
  | 'PaymentSucceeded'
  | 'PaymentFailed'
  | 'OrderConfirmed'
  | 'OrderCancelled'
  | 'NotificationRequested';

export interface EventEnvelope<T = Record<string, unknown>> {
  event_id: string;
  event_type: DomainEventType;
  event_version: number;
  aggregate_id: string;
  aggregate_type: string;
  partition_key: string;
  store_id?: string | null;
  product_id?: string | null;
  occurred_at: string;
  correlation_id: string;
  causation_id?: string | null;
  payload: T;
}

type ConsumerHandler = (event: EventEnvelope) => Promise<void>;

interface RegisteredConsumer {
  group: string;
  eventTypes: DomainEventType[];
  handler: ConsumerHandler;
}

const consumers: RegisteredConsumer[] = [];
let isRelaying = false;

export function registerConsumer(
  group: string,
  eventTypes: DomainEventType[],
  handler: ConsumerHandler,
): void {
  consumers.push({ group, eventTypes, handler });
}

export function buildOutboxEvent(params: {
  eventType: DomainEventType;
  aggregateId: string;
  aggregateType: string;
  storeId?: string | null;
  productId?: string | null;
  correlationId: string;
  causationId?: string | null;
  payload: Record<string, unknown>;
}): typeof outboxEvents.$inferInsert {
  const partitionKey =
    params.storeId && params.productId
      ? `${params.storeId}:${params.productId}`
      : params.aggregateId;
  return {
    eventId: `evt_${crypto.randomUUID()}`,
    eventType: params.eventType,
    eventVersion: 1,
    aggregateId: params.aggregateId,
    aggregateType: params.aggregateType,
    partitionKey,
    storeId: params.storeId ?? null,
    productId: params.productId ?? null,
    occurredAt: new Date(),
    correlationId: params.correlationId,
    causationId: params.causationId ?? null,
    payload: params.payload,
    status: 'PENDING',
    attempts: 0,
    nextRetryAt: new Date(),
  };
}

export async function dispatchEventToConsumers(event: EventEnvelope): Promise<void> {
  const matching = consumers.filter((c) => c.eventTypes.includes(event.event_type));
  for (const consumer of matching) {
    // Idempotent consumer check via inbox_events composite PK (consumer_group, event_id)
    const inserted = await db
      .insert(inboxEvents)
      .values({
        consumerGroup: consumer.group,
        eventId: event.event_id,
        eventType: event.event_type,
        status: 'PROCESSED',
      })
      .onConflictDoNothing()
      .returning({ eventId: inboxEvents.eventId });

    if (inserted.length === 0) {
      // Already processed by this consumer group — skip duplicate safely
      continue;
    }

    try {
      await consumer.handler(event);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await db
        .update(inboxEvents)
        .set({ status: 'FAILED', errorMessage: msg })
        .where(
          and(
            eq(inboxEvents.consumerGroup, consumer.group),
            eq(inboxEvents.eventId, event.event_id),
          ),
        );

      await db.insert(dlqEvents).values({
        id: `dlq_${crypto.randomUUID()}`,
        originalEventId: event.event_id,
        eventType: event.event_type,
        consumerGroup: consumer.group,
        partitionKey: event.partition_key,
        payload: event.payload,
        errorReason: msg,
        attempts: 1,
      });
      metrics.counters.dlqEnqueued += 1;
      logEvent({
        level: 'ERROR',
        service: 'event-bus',
        eventType: 'ConsumerDLQ',
        correlationId: event.correlation_id,
        message: `Consumer ${consumer.group} moved event ${event.event_id} to DLQ: ${msg}`,
        metadata: { eventType: event.event_type, partitionKey: event.partition_key },
      });
    }
  }
}

/**
 * Transactional Outbox Relay: polls PENDING rows and dispatches them partitioned by store:product.
 * Safe during broker outage (leaves rows PENDING with backoff instead of losing events).
 */
export async function relayOutboxBatch(limit = 50): Promise<{ published: number; failed: number }> {
  if (isRelaying || coordinator.chaos.brokerOutage) {
    return { published: 0, failed: 0 };
  }
  isRelaying = true;
  let published = 0;
  let failed = 0;

  try {
    const rows = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.status, 'PENDING'), lte(outboxEvents.nextRetryAt, new Date())))
      .orderBy(asc(outboxEvents.occurredAt))
      .limit(limit);

    for (const row of rows) {
      const envelope: EventEnvelope = {
        event_id: row.eventId,
        event_type: row.eventType as DomainEventType,
        event_version: row.eventVersion,
        aggregate_id: row.aggregateId,
        aggregate_type: row.aggregateType,
        partition_key: row.partitionKey,
        store_id: row.storeId,
        product_id: row.productId,
        occurred_at: row.occurredAt.toISOString(),
        correlation_id: row.correlationId,
        causation_id: row.causationId,
        payload: (row.payload as Record<string, unknown>) ?? {},
      };

      try {
        await dispatchEventToConsumers(envelope);
        await db
          .update(outboxEvents)
          .set({ status: 'PUBLISHED', publishedAt: new Date(), attempts: row.attempts + 1 })
          .where(eq(outboxEvents.eventId, row.eventId));
        metrics.counters.outboxPublished += 1;
        published += 1;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const attempts = row.attempts + 1;
        const backoffMs = Math.min(30_000, 500 * 2 ** attempts);
        await db
          .update(outboxEvents)
          .set({
            status: attempts >= 5 ? 'FAILED' : 'PENDING',
            attempts,
            lastError: msg,
            nextRetryAt: new Date(Date.now() + backoffMs),
          })
          .where(eq(outboxEvents.eventId, row.eventId));
        failed += 1;
      }
    }

    const [{ count: backlog }] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(outboxEvents)
      .where(eq(outboxEvents.status, 'PENDING'));
    const [{ count: dlqCount }] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(dlqEvents)
      .where(isNull(dlqEvents.replayedAt));

    metrics.gauges.outboxBacklog = backlog ?? 0;
    metrics.gauges.consumerLag = backlog ?? 0;
    metrics.gauges.dlqCount = dlqCount ?? 0;
  } finally {
    isRelaying = false;
  }

  return { published, failed };
}

export async function replayDlqEvent(dlqId: string): Promise<{ replayed: boolean; error?: string }> {
  const [dlq] = await db.select().from(dlqEvents).where(eq(dlqEvents.id, dlqId)).limit(1);
  if (!dlq) return { replayed: false, error: 'DLQ event not found' };

  const target = consumers.find((c) => c.group === dlq.consumerGroup);
  if (!target) return { replayed: false, error: 'Consumer group not registered' };

  try {
    await target.handler({
      event_id: dlq.originalEventId,
      event_type: dlq.eventType as DomainEventType,
      event_version: 1,
      aggregate_id: dlq.partitionKey,
      aggregate_type: 'Replay',
      partition_key: dlq.partitionKey,
      occurred_at: new Date().toISOString(),
      correlation_id: `replay_${dlq.id}`,
      payload: (dlq.payload as Record<string, unknown>) ?? {},
    });
    await db
      .update(dlqEvents)
      .set({ replayedAt: new Date() })
      .where(eq(dlqEvents.id, dlqId));
    await db
      .update(inboxEvents)
      .set({ status: 'PROCESSED', errorMessage: null })
      .where(
        and(
          eq(inboxEvents.consumerGroup, dlq.consumerGroup),
          eq(inboxEvents.eventId, dlq.originalEventId),
        ),
      );
    return { replayed: true };
  } catch (err) {
    return { replayed: false, error: err instanceof Error ? err.message : String(err) };
  }
}

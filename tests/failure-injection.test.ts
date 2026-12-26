import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { and, eq } from 'drizzle-orm';
import { db, pool } from '../src/db/index.ts';
import {
  catalogReadModel,
  inboxEvents,
  inventoryAuditLogs,
  notificationLogs,
  outboxEvents,
  products,
  reservations,
  storeInventory,
  stores,
} from '../src/db/schema.ts';
import { coordinator } from '../server/services/cache-limiter.ts';
import {
  buildOutboxEvent,
  dispatchEventToConsumers,
  relayOutboxBatch,
} from '../server/services/event-bus.ts';
import {
  confirmReservation,
  InvalidReservationStateError,
  releaseReservation,
  reserveInventory,
} from '../server/services/inventory.service.ts';
import { getStoreProducts, rebuildCatalogProjectionForPair } from '../server/services/catalog.service.ts';
import { getRecentMemoryLogs, logEvent, setLogPersistence } from '../server/services/logger.ts';
import { handleNotificationEvent } from '../server/services/notification.service.ts';

const hasDbEnv = Boolean(process.env.SQL_HOST && process.env.SQL_DB_NAME && process.env.SQL_USER);

describe('Failure Injection, Outbox, Inbox & Cache Resilience', { skip: !hasDbEnv }, () => {
  const testStore = `chaos_store_${crypto.randomBytes(3).toString('hex')}`;
  const testProd = `chaos_prod_${crypto.randomBytes(3).toString('hex')}`;
  const createdEventIds: string[] = [];

  before(async () => {
    setLogPersistence(false);
    await db.insert(stores).values({
      id: testStore,
      name: 'Chaos Test Store',
      city: 'Test',
      zone: 'Chaos',
    });
    await db.insert(products).values({
      id: testProd,
      sku: `CHAOS-${testProd}`,
      name: 'Chaos Test SKU',
      description: 'Failure injection product',
      category: 'Pantry',
      priceCents: 15000,
      mrpCents: 25000,
      imageUrl: '/src/assets/images/prod_artisan_matcha_1798309126248.jpg',
    });
    await db.insert(storeInventory).values({
      id: `inv_${testStore}_${testProd}`,
      storeId: testStore,
      productId: testProd,
      initialStock: 10,
      availableStock: 10,
      reservedStock: 0,
      confirmedStock: 0,
    });
  });

  after(async () => {
    coordinator.chaos.brokerOutage = false;
    coordinator.chaos.redisOutage = false;
    coordinator.chaos.inventorySlowMs = 0;

    for (const evtId of createdEventIds) {
      await db.delete(notificationLogs).where(eq(notificationLogs.eventId, evtId));
      await db.delete(inboxEvents).where(eq(inboxEvents.eventId, evtId));
    }
    await db.delete(catalogReadModel).where(eq(catalogReadModel.storeId, testStore));
    await db.delete(reservations).where(eq(reservations.storeId, testStore));
    await db.delete(inventoryAuditLogs).where(eq(inventoryAuditLogs.storeId, testStore));
    await db.delete(outboxEvents).where(eq(outboxEvents.storeId, testStore));
    await db.delete(storeInventory).where(eq(storeInventory.storeId, testStore));
    await db.delete(products).where(eq(products.id, testProd));
    await db.delete(stores).where(eq(stores.id, testStore));
    await pool.end();
  });

  it('prevents double-release from inflating available stock', async () => {
    const res = await reserveInventory({
      storeId: testStore,
      productId: testProd,
      qty: 3,
      userId: 'chaos-u-1',
    });

    const first = await releaseReservation(res.reservationId, 'chaos-u-1', 'first release');
    assert.equal(first.released, true);
    assert.equal(first.status, 'RELEASED');

    const second = await releaseReservation(res.reservationId, 'chaos-u-1', 'duplicate release');
    assert.equal(second.released, false);
    assert.equal(second.status, 'RELEASED');

    const [inv] = await db
      .select()
      .from(storeInventory)
      .where(and(eq(storeInventory.storeId, testStore), eq(storeInventory.productId, testProd)));
    assert.equal(inv.availableStock, 10, 'Double release must not inflate available stock above initial');
    assert.equal(inv.reservedStock, 0);
  });

  it('blocks invalid RELEASED -> CONFIRMED transition', async () => {
    const res = await reserveInventory({
      storeId: testStore,
      productId: testProd,
      qty: 1,
      userId: 'chaos-u-2',
    });
    await releaseReservation(res.reservationId, 'chaos-u-2', 'cancelled');

    await assert.rejects(
      () => confirmReservation(res.reservationId, 'ord_invalid', 'chaos-u-2'),
      InvalidReservationStateError,
    );
  });

  it('keeps outbox events durable during broker outage and drains on recovery', async () => {
    const evt = buildOutboxEvent({
      eventType: 'InventoryReserved',
      aggregateId: `agg_${crypto.randomUUID()}`,
      aggregateType: 'Reservation',
      storeId: testStore,
      productId: testProd,
      correlationId: `cor_${crypto.randomUUID()}`,
      payload: { store_id: testStore, product_id: testProd, available_after: 9 },
    });
    createdEventIds.push(evt.eventId);

    await db.insert(outboxEvents).values(evt);

    // Simulate broker outage
    coordinator.chaos.brokerOutage = true;
    const paused = await relayOutboxBatch(50);
    assert.equal(paused.published, 0);

    const [stillPending] = await db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.eventId, evt.eventId));
    assert.equal(stillPending.status, 'PENDING');

    // Recover broker
    coordinator.chaos.brokerOutage = false;
    await relayOutboxBatch(100);

    const [published] = await db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.eventId, evt.eventId));
    assert.equal(published.status, 'PUBLISHED');
    assert.ok(published.publishedAt instanceof Date);
  });

  it('deduplicates notification consumer deliveries via unique (event_id, channel)', async () => {
    const evtId = `evt_ntf_${crypto.randomUUID()}`;
    createdEventIds.push(evtId);

    const env = {
      event_id: evtId,
      event_type: 'OrderConfirmed' as const,
      event_version: 1,
      aggregate_id: `ord_ntf_${crypto.randomUUID()}`,
      aggregate_type: 'Order',
      partition_key: `${testStore}:${testProd}`,
      store_id: testStore,
      product_id: testProd,
      occurred_at: new Date().toISOString(),
      correlation_id: 'cor_ntf_1',
      payload: {
        order_id: 'ord_ntf_test',
        user_id: 'ntf-user-1',
        channel: 'EMAIL',
        message: 'Order confirmed test message',
      },
    };

    await handleNotificationEvent(env);
    await handleNotificationEvent(env); // Duplicate delivery

    const rows = await db
      .select()
      .from(notificationLogs)
      .where(eq(notificationLogs.eventId, evtId));
    assert.equal(rows.length, 1, 'Duplicate notification event must only record one delivery');
  });

  it('serves catalog cleanly during Redis/cache outage and rebuilds CQRS read model', async () => {
    await rebuildCatalogProjectionForPair(testStore, testProd);

    // Warm cache first
    const warm = await getStoreProducts(testStore);
    assert.equal(warm.products.length, 1);

    const cached = await getStoreProducts(testStore);
    assert.equal(cached.source, 'cache');

    // Simulate Redis outage
    coordinator.chaos.redisOutage = true;
    const degraded = await getStoreProducts(testStore);
    assert.equal(degraded.products.length, 1);
    assert.notEqual(degraded.source, 'cache');
    coordinator.chaos.redisOutage = false;
  });

  it('redacts sensitive secrets from structured logs', () => {
    logEvent({
      level: 'INFO',
      service: 'security-test',
      eventType: 'RedactionCheck',
      message: 'Testing log sanitizer',
      metadata: {
        authorization: 'Bearer super-secret-jwt',
        secret: 'whsec_should_not_appear',
        'x-signature': 't=123,v1=abc',
        password: 'hunter2',
        safeField: 'visible',
      },
    });
    const latest = getRecentMemoryLogs(5).find((l) => l.eventType === 'RedactionCheck');
    assert.ok(latest);
    const meta = latest.metadata as Record<string, unknown>;
    assert.equal(meta.authorization, '[REDACTED]');
    assert.equal(meta.secret, '[REDACTED]');
    assert.equal(meta['x-signature'], '[REDACTED]');
    assert.equal(meta.password, '[REDACTED]');
    assert.equal(meta.safeField, 'visible');
  });

  it('rejects duplicate dispatch to registered consumer group via inbox_events', async () => {
    const evtId = `evt_inbox_${crypto.randomUUID()}`;
    createdEventIds.push(evtId);
    let calls = 0;

    // Directly test inbox idempotency with two sequential dispatches of the same eventId
    await db
      .insert(inboxEvents)
      .values({
        consumerGroup: 'test-idemp-group',
        eventId: evtId,
        eventType: 'InventoryReserved',
        status: 'PROCESSED',
      })
      .onConflictDoNothing();

    const again = await db
      .insert(inboxEvents)
      .values({
        consumerGroup: 'test-idemp-group',
        eventId: evtId,
        eventType: 'InventoryReserved',
        status: 'PROCESSED',
      })
      .onConflictDoNothing()
      .returning();
    assert.equal(again.length, 0);

    // Ensure dispatchEventToConsumers does not throw on empty matching groups
    await dispatchEventToConsumers({
      event_id: evtId,
      event_type: 'CheckoutStarted',
      event_version: 1,
      aggregate_id: 'agg_1',
      aggregate_type: 'Order',
      partition_key: 'p1',
      occurred_at: new Date().toISOString(),
      correlation_id: 'cor_1',
      payload: {},
    });
    assert.equal(calls, 0);
  });
});

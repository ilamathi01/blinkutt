import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import { db, pool } from '../src/db/index.ts';
import {
  idempotencyKeys,
  inventoryAuditLogs,
  orderItems,
  orders,
  outboxEvents,
  payments,
  products,
  reservations,
  storeInventory,
  stores,
} from '../src/db/schema.ts';
import { reserveInventory } from '../server/services/inventory.service.ts';
import {
  IdempotencyConflictError,
  processPaymentWebhook,
  startCheckoutSaga,
} from '../server/services/checkout.service.ts';
import { setLogPersistence } from '../server/services/logger.ts';

const hasDbEnv = Boolean(process.env.SQL_HOST && process.env.SQL_DB_NAME && process.env.SQL_USER);

describe('Checkout Saga, Idempotency & Webhook Settlement', { skip: !hasDbEnv }, () => {
  const testStore = `saga_store_${crypto.randomBytes(3).toString('hex')}`;
  const testProd = `saga_prod_${crypto.randomBytes(3).toString('hex')}`;

  before(async () => {
    setLogPersistence(false);
    await db.insert(stores).values({
      id: testStore,
      name: 'Saga Store',
      city: 'Test',
      zone: 'Zone B',
    });
    await db.insert(products).values({
      id: testProd,
      sku: `SKU-${testProd}`,
      name: 'Saga SKU',
      description: 'Test product',
      category: 'Pantry',
      priceCents: 25000,
      mrpCents: 35000,
      imageUrl: '/src/assets/images/prod_olive_oil_1798309124555.jpg',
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
    const ords = await db.select({ id: orders.id }).from(orders).where(eq(orders.storeId, testStore));
    for (const o of ords) {
      await db.delete(payments).where(eq(payments.orderId, o.id));
      await db.delete(orderItems).where(eq(orderItems.orderId, o.id));
      await db.delete(orders).where(eq(orders.id, o.id));
    }
    await db.delete(idempotencyKeys).where(eq(idempotencyKeys.scope, 'checkout:saga-user-1'));
    await db.delete(reservations).where(eq(reservations.storeId, testStore));
    await db.delete(inventoryAuditLogs).where(eq(inventoryAuditLogs.storeId, testStore));
    await db.delete(outboxEvents).where(eq(outboxEvents.storeId, testStore));
    await db.delete(storeInventory).where(eq(storeInventory.storeId, testStore));
    await db.delete(products).where(eq(products.id, testProd));
    await db.delete(stores).where(eq(stores.id, testStore));
    await pool.end();
  });

  it('completes checkout idempotently and handles duplicate webhooks', async () => {
    const res = await reserveInventory({
      storeId: testStore,
      productId: testProd,
      qty: 2,
      userId: 'saga-user-1',
    });

    const key = `idk_${crypto.randomUUID()}`;
    const first = await startCheckoutSaga({
      reservationId: res.reservationId,
      userId: 'saga-user-1',
      idempotencyKey: key,
    });
    const replay = await startCheckoutSaga({
      reservationId: res.reservationId,
      userId: 'saga-user-1',
      idempotencyKey: key,
    });
    assert.equal(replay.id, first.id);
    assert.equal(replay.replayed, true);

    await assert.rejects(
      () =>
        startCheckoutSaga({
          reservationId: 'different-res-id',
          userId: 'saga-user-1',
          idempotencyKey: key,
        }),
      IdempotencyConflictError,
    );

    const wh1 = await processPaymentWebhook({
      event_id: `evt_ok_${crypto.randomUUID()}`,
      order_id: first.id,
      status: 'SUCCEEDED',
    });
    assert.equal(wh1.orderStatus, 'CONFIRMED');

    const whDup = await processPaymentWebhook({
      event_id: `evt_dup_${crypto.randomUUID()}`,
      order_id: first.id,
      status: 'SUCCEEDED',
    });
    assert.equal(whDup.duplicate, true);

    const [inv] = await db
      .select()
      .from(storeInventory)
      .where(eq(storeInventory.storeId, testStore));
    assert.equal(inv.confirmedStock, 2);
    assert.equal(inv.availableStock, 8);
    assert.equal(inv.reservedStock, 0);
  });

  it('retains inventory on AMBIGUOUS payment and releases on definitive FAILED', async () => {
    const res = await reserveInventory({
      storeId: testStore,
      productId: testProd,
      qty: 1,
      userId: 'saga-user-1',
    });

    const ord = await startCheckoutSaga({
      reservationId: res.reservationId,
      userId: 'saga-user-1',
      idempotencyKey: `idk_${crypto.randomUUID()}`,
    });

    const amb = await processPaymentWebhook({
      event_id: `evt_amb_${crypto.randomUUID()}`,
      order_id: ord.id,
      status: 'AMBIGUOUS',
    });
    assert.equal(amb.orderStatus, 'RECONCILING');

    const [invDuring] = await db
      .select()
      .from(storeInventory)
      .where(eq(storeInventory.storeId, testStore));
    assert.equal(invDuring.reservedStock, 1, 'Stock must remain held while payment is ambiguous');

    const fail = await processPaymentWebhook({
      event_id: `evt_fail_${crypto.randomUUID()}`,
      order_id: ord.id,
      status: 'FAILED',
      failure_reason: 'Issuer declined',
    });
    assert.equal(fail.orderStatus, 'CANCELLED');

    const [invAfter] = await db
      .select()
      .from(storeInventory)
      .where(eq(storeInventory.storeId, testStore));
    assert.equal(invAfter.reservedStock, 0);
    assert.equal(invAfter.availableStock, 8);
  });
});

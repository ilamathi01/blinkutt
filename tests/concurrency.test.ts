import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { and, eq } from 'drizzle-orm';
import { db, pool } from '../src/db/index.ts';
import {
  inventoryAuditLogs,
  outboxEvents,
  products,
  reservations,
  storeInventory,
  stores,
} from '../src/db/schema.ts';
import {
  expireReservations,
  InsufficientStockError,
  reserveInventory,
} from '../server/services/inventory.service.ts';
import { setLogPersistence } from '../server/services/logger.ts';

const hasDbEnv = Boolean(process.env.SQL_HOST && process.env.SQL_DB_NAME && process.env.SQL_USER);

describe('PostgreSQL Zero-Oversell Concurrency', { skip: !hasDbEnv }, () => {
  const testStore = `test_store_${crypto.randomBytes(3).toString('hex')}`;
  const testProd = `test_prod_${crypto.randomBytes(3).toString('hex')}`;

  before(async () => {
    setLogPersistence(false);
    await db.insert(stores).values({
      id: testStore,
      name: 'Concurrency Test Store',
      city: 'Test',
      zone: 'Zone A',
    });
    await db.insert(products).values({
      id: testProd,
      sku: `SKU-${testProd}`,
      name: 'Hot Flash SKU',
      description: 'Test product',
      category: 'Pantry',
      priceCents: 10000,
      mrpCents: 20000,
      imageUrl: '/src/assets/images/prod_saffron_almonds_1798309125600.jpg',
    });
  });

  after(async () => {
    await db.delete(reservations).where(eq(reservations.storeId, testStore));
    await db.delete(inventoryAuditLogs).where(eq(inventoryAuditLogs.storeId, testStore));
    await db.delete(outboxEvents).where(eq(outboxEvents.storeId, testStore));
    await db.delete(storeInventory).where(eq(storeInventory.storeId, testStore));
    await db.delete(products).where(eq(products.id, testProd));
    await db.delete(stores).where(eq(stores.id, testStore));
    await pool.end();
  });

  it('prevents overselling under 40 concurrent reservations for 5 units', async () => {
    await db.insert(storeInventory).values({
      id: `inv_${testStore}_${testProd}`,
      storeId: testStore,
      productId: testProd,
      initialStock: 5,
      availableStock: 5,
      reservedStock: 0,
      confirmedStock: 0,
    });

    const results = await Promise.allSettled(
      Array.from({ length: 40 }, (_, i) =>
        reserveInventory({
          storeId: testStore,
          productId: testProd,
          qty: 1,
          userId: `u-${i}`,
          ttlSeconds: 60,
        }),
      ),
    );

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejectedStock = results.filter(
      (r) => r.status === 'rejected' && r.reason instanceof InsufficientStockError,
    );

    assert.equal(fulfilled.length, 5, 'Exactly 5 reservations must succeed');
    assert.equal(rejectedStock.length, 35, 'Remaining 35 requests must be rejected out-of-stock');

    const [row] = await db
      .select()
      .from(storeInventory)
      .where(and(eq(storeInventory.storeId, testStore), eq(storeInventory.productId, testProd)));
    assert.equal(row.availableStock, 0);
    assert.equal(row.reservedStock, 5);
    assert.ok(row.availableStock >= 0);
  });

  it('expires stale reservations safely across concurrent sweepers', async () => {
    await db
      .update(reservations)
      .set({ expiresAt: new Date(Date.now() - 5000) })
      .where(eq(reservations.storeId, testStore));

    const [c1, c2] = await Promise.all([expireReservations(50), expireReservations(50)]);
    assert.equal(c1 + c2, 5);

    const [row] = await db
      .select()
      .from(storeInventory)
      .where(and(eq(storeInventory.storeId, testStore), eq(storeInventory.productId, testProd)));
    assert.equal(row.availableStock, 5, 'All 5 expired units must be restored once');
    assert.equal(row.reservedStock, 0);
  });
});

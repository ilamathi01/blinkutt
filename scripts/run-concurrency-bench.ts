import crypto from 'node:crypto';
import dotenv from 'dotenv';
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
import { InsufficientStockError, reserveInventory } from '../server/services/inventory.service.ts';
import { setLogPersistence } from '../server/services/logger.ts';

dotenv.config();
setLogPersistence(false);

const CONCURRENCY = Number(process.env.CONCURRENCY || 200);
const INITIAL_STOCK = Number(process.env.INITIAL_STOCK || 50);

async function main() {
  const storeId = `bench_${crypto.randomBytes(3).toString('hex')}`;
  const productId = `bench_prod_${crypto.randomBytes(3).toString('hex')}`;

  await db.insert(stores).values({
    id: storeId,
    name: 'Bench Dark Store',
    city: 'Benchmark',
    zone: 'Load',
  });
  await db.insert(products).values({
    id: productId,
    sku: `BENCH-${productId}`,
    name: 'Benchmark Product',
    description: 'Zero-oversell benchmark SKU',
    category: 'Pantry',
    priceCents: 10000,
    mrpCents: 20000,
    imageUrl: '/src/assets/images/prod_saffron_almonds_1798309125600.jpg',
  });
  await db.insert(storeInventory).values({
    id: `inv_${storeId}_${productId}`,
    storeId,
    productId,
    initialStock: INITIAL_STOCK,
    availableStock: INITIAL_STOCK,
    reservedStock: 0,
    confirmedStock: 0,
  });

  const latencies: number[] = [];
  const t0 = Date.now();
  const outcomes = await Promise.allSettled(
    Array.from({ length: CONCURRENCY }, async (_, i) => {
      const s = Date.now();
      try {
        await reserveInventory({
          storeId,
          productId,
          qty: 1,
          userId: `bench-u-${i}`,
          ttlSeconds: 60,
        });
      } finally {
        latencies.push(Date.now() - s);
      }
    }),
  );
  const totalMs = Date.now() - t0;

  const succeeded = outcomes.filter((o) => o.status === 'fulfilled').length;
  const rejected409 = outcomes.filter(
    (o) => o.status === 'rejected' && o.reason instanceof InsufficientStockError,
  ).length;

  const [finalRow] = await db
    .select()
    .from(storeInventory)
    .where(and(eq(storeInventory.storeId, storeId), eq(storeInventory.productId, productId)));

  latencies.sort((a, b) => a - b);
  const pct = (p: number) => latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))] ?? 0;

  const report = {
    initialStock: INITIAL_STOCK,
    concurrentRequests: CONCURRENCY,
    succeeded,
    rejectedOutOfStock: rejected409,
    finalAvailableStock: finalRow?.availableStock ?? 0,
    finalReservedStock: finalRow?.reservedStock ?? 0,
    oversellCount: Math.max(0, succeeded - INITIAL_STOCK) + Math.max(0, -(finalRow?.availableStock ?? 0)),
    totalDurationMs: totalMs,
    throughputRps: Math.round((CONCURRENCY / Math.max(1, totalMs)) * 1000),
    p50Ms: pct(50),
    p95Ms: pct(95),
    p99Ms: pct(99),
  };

  console.log(JSON.stringify(report, null, 2));

  await db.delete(reservations).where(eq(reservations.storeId, storeId));
  await db.delete(inventoryAuditLogs).where(eq(inventoryAuditLogs.storeId, storeId));
  await db.delete(outboxEvents).where(eq(outboxEvents.storeId, storeId));
  await db.delete(storeInventory).where(eq(storeInventory.storeId, storeId));
  await db.delete(products).where(eq(products.id, productId));
  await db.delete(stores).where(eq(stores.id, storeId));
  await pool.end();
}

main().catch((err) => {
  console.error('Bench failed:', err);
  process.exit(1);
});

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { after, describe, it } from 'node:test';
import dotenv from 'dotenv';
dotenv.config();

import { and, eq, inArray, sql } from 'drizzle-orm';
import { db, pool } from '../src/db/index.ts';
import {
  catalogReadModel,
  inboxEvents,
  outboxEvents,
  products,
  storeInventory,
  stores,
} from '../src/db/schema.ts';

const TEST_STORE = `chaos-store-${Date.now()}`;
const TEST_PRODUCT = `chaos-prod-${Date.now()}`;

function spawnWorker() {
  return spawn('npx', ['tsx', 'scripts/outbox-worker.ts'], {
    env: { ...process.env, WORKER_POLL_MS: '80' },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
}

function killWorker(child: ReturnType<typeof spawnWorker>, signal: NodeJS.Signals) {
  try {
    if (child.pid) process.kill(-child.pid, signal);
  } catch {
    // Already exited
  }
}

describe('G1 Chaos Test: SIGKILL Outbox Consumer Mid-Flow & Recovery', () => {
  const eventIds: string[] = [];

  after(async () => {
    await db.delete(inboxEvents).where(inArray(inboxEvents.eventId, eventIds.length ? eventIds : ['__none__']));
    await db.delete(outboxEvents).where(inArray(outboxEvents.eventId, eventIds.length ? eventIds : ['__none__']));
    await db.delete(catalogReadModel).where(and(eq(catalogReadModel.storeId, TEST_STORE), eq(catalogReadModel.productId, TEST_PRODUCT)));
    await db.delete(storeInventory).where(and(eq(storeInventory.storeId, TEST_STORE), eq(storeInventory.productId, TEST_PRODUCT)));
    await db.delete(products).where(eq(products.id, TEST_PRODUCT));
    await db.delete(stores).where(eq(stores.id, TEST_STORE));
    await pool.end();
  });

  it('recovers cleanly with zero duplicate deliveries after SIGKILL mid-drain', async () => {
    await db.insert(stores).values({
      id: TEST_STORE,
      name: 'Chaos Recovery Store',
      city: 'Bengaluru',
      zone: 'Indiranagar',
      status: 'ACTIVE',
    });

    await db.insert(products).values({
      id: TEST_PRODUCT,
      sku: `CHS-${Date.now().toString().slice(-6)}`,
      name: 'Chaos Test SKU',
      description: 'Validates SIGKILL recovery and exactly-once inbox deduplication.',
      category: 'Pantry',
      unitLabel: '1 unit',
      priceCents: 19900,
      mrpCents: 29900,
      currency: 'INR',
      imageUrl: '/src/assets/images/prod_saffron_almonds_1798309125600.jpg',
      isFlashSale: true,
      maxQtyPerUser: 10,
    });

    const TOTAL_EVENTS = 12;
    await db.insert(storeInventory).values({
      id: `inv_${TEST_STORE}_${TEST_PRODUCT}`,
      storeId: TEST_STORE,
      productId: TEST_PRODUCT,
      initialStock: 20,
      availableStock: 20 - TOTAL_EVENTS,
      reservedStock: TOTAL_EVENTS,
      confirmedStock: 0,
      version: TOTAL_EVENTS + 1,
    });

    const baseTime = Date.now() - TOTAL_EVENTS * 1000;
    for (let i = 1; i <= TOTAL_EVENTS; i += 1) {
      const id = `evt_chaos_${i}_${crypto.randomUUID()}`;
      eventIds.push(id);
      await db.insert(outboxEvents).values({
        eventId: id,
        eventType: 'InventoryReserved',
        eventVersion: 1,
        aggregateId: `res_${i}`,
        aggregateType: 'Reservation',
        partitionKey: `${TEST_STORE}:${TEST_PRODUCT}`,
        storeId: TEST_STORE,
        productId: TEST_PRODUCT,
        occurredAt: new Date(baseTime + i * 1000),
        correlationId: `corr_chaos_${i}`,
        payload: {
          store_id: TEST_STORE,
          product_id: TEST_PRODUCT,
          available_after: 20 - i,
          reserved_after: i,
          confirmed_after: 0,
        },
        status: 'PENDING',
        attempts: 0,
        nextRetryAt: new Date(baseTime),
      });
    }

    // 1. Spawn first worker and SIGKILL it mid-flow after at least 1 batch begins
    const worker1 = spawnWorker();
    await new Promise<void>((resolve) => {
      let killed = false;
      const timer = setTimeout(() => {
        if (!killed) {
          killed = true;
          killWorker(worker1, 'SIGKILL');
          resolve();
        }
      }, 2500);
      worker1.stdout.on('data', (buf) => {
        const text = buf.toString();
        if (!killed && text.includes('BatchProcessed')) {
          killed = true;
          clearTimeout(timer);
          killWorker(worker1, 'SIGKILL');
          resolve();
        }
      });
    });

    await new Promise((r) => setTimeout(r, 400));

    // 2. Spawn replacement worker to drain the remaining outbox events
    const worker2 = spawnWorker();
    try {
      const deadline = Date.now() + 20_000;
      let remaining = TOTAL_EVENTS;
      while (Date.now() < deadline) {
        const [{ count }] = await db
          .select({ count: sql<number>`count(*)::int` })
          .from(outboxEvents)
          .where(and(inArray(outboxEvents.eventId, eventIds), eq(outboxEvents.status, 'PENDING')));
        remaining = count ?? 0;
        if (remaining === 0) break;
        await new Promise((r) => setTimeout(r, 300));
      }
      assert.equal(remaining, 0, 'Replacement worker must drain every remaining outbox event');
    } finally {
      killWorker(worker2, 'SIGTERM');
      await new Promise((r) => setTimeout(r, 200));
    }

    // 3. Assert exactly-once inbox processing & converged CQRS projection
    const [{ inboxCount }] = await db
      .select({ inboxCount: sql<number>`count(*)::int` })
      .from(inboxEvents)
      .where(
        and(
          inArray(inboxEvents.eventId, eventIds),
          eq(inboxEvents.consumerGroup, 'catalog-projector'),
        ),
      );
    assert.equal(inboxCount, TOTAL_EVENTS, 'Inbox must contain exactly one entry per event');

    const [proj] = await db
      .select()
      .from(catalogReadModel)
      .where(
        and(eq(catalogReadModel.storeId, TEST_STORE), eq(catalogReadModel.productId, TEST_PRODUCT)),
      )
      .limit(1);
    assert.ok(proj, 'CQRS read model projection must exist after recovery');
    assert.equal(proj.availableStock, 20 - TOTAL_EVENTS);
    assert.equal(proj.reservedStock, TOTAL_EVENTS);
  });
});

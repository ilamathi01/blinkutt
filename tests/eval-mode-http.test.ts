import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { after, before, describe, it } from 'node:test';
import { and, eq } from 'drizzle-orm';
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
import { signPaymentWebhook } from '../server/services/payment.service.ts';

const hasDbEnv = Boolean(process.env.SQL_HOST && process.env.SQL_DB_NAME && process.env.SQL_USER);
const TEST_PORT = 3999;
const TEST_URL = `http://127.0.0.1:${TEST_PORT}`;
const TEST_SECRET = `test_eval_wh_${crypto.randomBytes(8).toString('hex')}`;

async function waitForHealth(url: string, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${url}/healthz`);
      if (r.ok) return;
    } catch {
      // Wait for boot
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Temporary EVAL_MODE server did not become healthy in time');
}

describe('Full EVAL_MODE=true HTTP Contract & 40-Way Race Suite', { skip: !hasDbEnv }, () => {
  let child: ChildProcess | null = null;
  const storeId = `eval_s_${crypto.randomBytes(3).toString('hex')}`;
  const productId = `eval_p_${crypto.randomBytes(3).toString('hex')}`;

  before(async () => {
    child = spawn('npx', ['tsx', 'server.ts'], {
      detached: true,
      env: {
        ...process.env,
        PORT: String(TEST_PORT),
        NODE_ENV: 'production',
        EVAL_MODE: 'true',
        PAYMENT_WEBHOOK_SECRET: TEST_SECRET,
        RATE_LIMIT_RPS: '500',
        RATE_LIMIT_BURST: '500',
      },
      stdio: 'ignore',
    });
    await waitForHealth(TEST_URL);
  });

  after(async () => {
    if (child?.pid) {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        // Already exited
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    const ords = await db.select({ id: orders.id }).from(orders).where(eq(orders.storeId, storeId));
    for (const o of ords) {
      await db.delete(payments).where(eq(payments.orderId, o.id));
      await db.delete(orderItems).where(eq(orderItems.orderId, o.id));
      await db.delete(orders).where(eq(orders.id, o.id));
    }
    await db.delete(reservations).where(eq(reservations.storeId, storeId));
    await db.delete(inventoryAuditLogs).where(eq(inventoryAuditLogs.storeId, storeId));
    await db.delete(outboxEvents).where(eq(outboxEvents.storeId, storeId));
    await db.delete(storeInventory).where(eq(storeInventory.storeId, storeId));
    await db.delete(products).where(eq(products.id, productId));
    await db.delete(stores).where(eq(stores.id, storeId));
    await db.delete(idempotencyKeys).where(eq(idempotencyKeys.userId, 'user-1'));
    await pool.end();
  });

  it('runs complete eval/setup -> 40x concurrent reserve -> idempotent checkout -> RBAC -> signed webhook -> CONFIRMED', async () => {
    // 1. Setup via exact contract
    const setupRes = await fetch(`${TEST_URL}/api/eval/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        store_id: storeId,
        product_id: productId,
        stock: 10,
        users: 40,
      }),
    });
    assert.equal(setupRes.status, 200);
    const setupJson = (await setupRes.json()) as { users: Array<{ id: string; token: string }> };
    assert.equal(setupJson.users.length, 40);

    // 2. Fire 40 simultaneous HTTP reservations competing for 10 units
    const reserveResponses = await Promise.all(
      setupJson.users.map((u) =>
        fetch(`${TEST_URL}/api/cart/reserve`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${u.token}`,
          },
          body: JSON.stringify({ store_id: storeId, product_id: productId, qty: 1 }),
        }).then(async (r) => ({ status: r.status, body: await r.json(), user: u })),
      ),
    );

    const wins = reserveResponses.filter((r) => r.status === 201);
    const conflicts = reserveResponses.filter((r) => r.status === 409);
    const unexpected = reserveResponses.filter((r) => r.status !== 201 && r.status !== 409);

    assert.equal(unexpected.length, 0, `Unexpected statuses: ${JSON.stringify(unexpected.map((u) => u.status))}`);
    assert.equal(wins.length, 10, 'Exactly 10 HTTP reservations must succeed');
    assert.equal(conflicts.length, 30, 'Exactly 30 HTTP reservations must return 409');

    // Verify authoritative DB state has zero oversell
    const [invAfterReserve] = await db
      .select()
      .from(storeInventory)
      .where(and(eq(storeInventory.storeId, storeId), eq(storeInventory.productId, productId)));
    assert.equal(invAfterReserve.availableStock, 0);
    assert.equal(invAfterReserve.reservedStock, 10);

    // 3. Checkout without Idempotency-Key -> 400
    const winner = wins[0];
    const otherUser = setupJson.users.find((u) => u.id !== winner.user.id)!;
    const missingKey = await fetch(`${TEST_URL}/api/checkout`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${winner.user.token}`,
      },
      body: JSON.stringify({ reservation_id: winner.body.reservation_id }),
    });
    assert.equal(missingKey.status, 400);

    // 4. Checkout with Idempotency-Key -> 201, replay -> 200 replayed: true, conflict -> 409
    const idemKey = `e2e_idk_${crypto.randomUUID()}`;
    const chk1 = await fetch(`${TEST_URL}/api/checkout`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${winner.user.token}`,
        'Idempotency-Key': idemKey,
      },
      body: JSON.stringify({ reservation_id: winner.body.reservation_id }),
    });
    assert.equal(chk1.status, 201);
    const ord1 = (await chk1.json()) as { id: string; status: string };
    assert.equal(ord1.status, 'PAYMENT_PENDING');

    const chkReplay = await fetch(`${TEST_URL}/api/checkout`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${winner.user.token}`,
        'Idempotency-Key': idemKey,
      },
      body: JSON.stringify({ reservation_id: winner.body.reservation_id }),
    });
    assert.equal(chkReplay.status, 200);
    const ordReplay = (await chkReplay.json()) as { id: string; replayed: boolean };
    assert.equal(ordReplay.id, ord1.id);
    assert.equal(ordReplay.replayed, true);

    const chkConflict = await fetch(`${TEST_URL}/api/checkout`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${winner.user.token}`,
        'Idempotency-Key': idemKey,
      },
      body: JSON.stringify({ reservation_id: 'res_different_payload' }),
    });
    assert.equal(chkConflict.status, 409);

    // 5. Cross-user RBAC check -> 403 Forbidden
    const crossUserGet = await fetch(`${TEST_URL}/api/orders/${ord1.id}`, {
      headers: { Authorization: `Bearer ${otherUser.token}` },
    });
    assert.equal(crossUserGet.status, 403);

    // 6. Signed payment webhook -> CONFIRMED
    const whBody = JSON.stringify({
      event_id: `evt_eval_${crypto.randomUUID()}`,
      order_id: ord1.id,
      status: 'SUCCEEDED',
    });
    const sig = signPaymentWebhook(whBody, undefined, TEST_SECRET);
    const whRes = await fetch(`${TEST_URL}/api/payments/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature': sig,
      },
      body: whBody,
    });
    assert.equal(whRes.status, 200);

    // 7. Duplicate signed webhook -> duplicate: true
    const whDup = await fetch(`${TEST_URL}/api/payments/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature': sig,
      },
      body: whBody,
    });
    assert.equal(whDup.status, 200);
    const dupJson = (await whDup.json()) as { duplicate: boolean };
    assert.equal(dupJson.duplicate, true);

    // 8. Owner reads order -> CONFIRMED
    const ownerGet = await fetch(`${TEST_URL}/api/orders/${ord1.id}`, {
      headers: { Authorization: `Bearer ${winner.user.token}` },
    });
    assert.equal(ownerGet.status, 200);
    const finalOrder = (await ownerGet.json()) as { id: string; status: string };
    assert.equal(finalOrder.status, 'CONFIRMED');
  });
});

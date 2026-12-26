import dotenv from 'dotenv';
dotenv.config();

import express from 'express';
import helmet from 'helmet';
import { eq } from 'drizzle-orm';
import { db, pool } from '../src/db/index.ts';
import { orders } from '../src/db/schema.ts';
import { requireAuth, type AuthRequest } from '../server/services/auth.ts';
import { IdempotencyConflictError, startCheckoutSaga } from '../server/services/checkout.service.ts';
import { InvalidReservationStateError } from '../server/services/inventory.service.ts';

const app = express();
app.use(helmet());
app.use(express.json());

app.get('/healthz', (_req, res) => {
  res.json({ status: 'ok', service: 'checkout-service' });
});

app.post('/api/checkout', requireAuth, async (req: AuthRequest, res) => {
  const idempotencyKey =
    typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'].trim() : '';
  const reservationId = typeof req.body?.reservation_id === 'string' ? req.body.reservation_id : '';
  if (!idempotencyKey || !reservationId) {
    res.status(400).json({ error: 'Idempotency-Key header and reservation_id are required' });
    return;
  }
  try {
    const out = await startCheckoutSaga({
      reservationId,
      userId: req.user!.id,
      idempotencyKey,
      correlationId: req.correlationId ?? `chk_${Date.now()}`,
    });
    res.status(out.replayed ? 200 : 201).json(out);
  } catch (err) {
    if (err instanceof IdempotencyConflictError || err instanceof InvalidReservationStateError) {
      res.status(409).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: 'Checkout saga failed' });
  }
});

app.get('/api/orders/:id', requireAuth, async (req: AuthRequest, res) => {
  const [order] = await db.select().from(orders).where(eq(orders.id, String(req.params.id))).limit(1);
  if (!order) {
    res.status(404).json({ error: 'Order not found' });
    return;
  }
  if (order.userId !== req.user!.id && req.user!.role !== 'admin' && req.user!.role !== 'ops') {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }
  res.json(order);
});

const port = Number(process.env.CHECKOUT_SERVICE_PORT || process.env.PORT || 3003);
const server = app.listen(port, '0.0.0.0', () => {
  console.log(JSON.stringify({ service: 'checkout-service', event: 'Started', port }));
});

process.once('SIGTERM', () => server.close(() => void pool.end().finally(() => process.exit(0))));

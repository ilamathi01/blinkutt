import dotenv from 'dotenv';
dotenv.config();

import express from 'express';
import helmet from 'helmet';
import { z } from 'zod';
import { pool } from '../src/db/index.ts';
import { requireAuth, type AuthRequest } from '../server/services/auth.ts';
import {
  InsufficientStockError,
  InvalidReservationStateError,
  expireReservations,
  releaseReservation,
  reserveInventory,
} from '../server/services/inventory.service.ts';

const app = express();
app.use(helmet());
app.use(express.json());

const reserveSchema = z.object({
  store_id: z.string().min(1).max(64),
  product_id: z.string().min(1).max(64),
  qty: z.number().int().min(1).max(100),
});

app.get('/healthz', (_req, res) => {
  res.json({ status: 'ok', service: 'inventory-service' });
});

app.post('/api/cart/reserve', requireAuth, async (req: AuthRequest, res) => {
  const parsed = reserveSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid reservation payload' });
    return;
  }
  try {
    const out = await reserveInventory({
      storeId: parsed.data.store_id,
      productId: parsed.data.product_id,
      qty: parsed.data.qty,
      userId: req.user!.id,
      correlationId: req.correlationId ?? `inv_${Date.now()}`,
    });
    res.status(201).json({ reservation_id: out.reservationId, ...out });
  } catch (err) {
    if (err instanceof InsufficientStockError) {
      res.status(409).json({ error: err.message });
      return;
    }
    if (err instanceof InvalidReservationStateError) {
      res.status(400).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: 'Inventory reservation failed' });
  }
});

app.post('/api/reservations/:id/release', requireAuth, async (req: AuthRequest, res) => {
  const out = await releaseReservation(String(req.params.id), req.user!.id, 'Released via inventory-service');
  res.json(out);
});

app.post('/internal/expire', requireAuth, async (_req, res) => {
  const expired = await expireReservations(100);
  res.json({ expired });
});

const port = Number(process.env.INVENTORY_SERVICE_PORT || process.env.PORT || 3002);
const server = app.listen(port, '0.0.0.0', () => {
  console.log(JSON.stringify({ service: 'inventory-service', event: 'Started', port }));
});

process.once('SIGTERM', () => server.close(() => void pool.end().finally(() => process.exit(0))));

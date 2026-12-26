import dotenv from 'dotenv';
dotenv.config();

import express, { type Request } from 'express';
import helmet from 'helmet';
import { pool } from '../src/db/index.ts';
import { processPaymentWebhook } from '../server/services/checkout.service.ts';
import { verifyPaymentWebhookSignature } from '../server/services/payment.service.ts';

interface RawBodyRequest extends Request {
  rawBody?: Buffer;
}

const app = express();
app.use(helmet());
app.use(
  express.json({
    verify: (req: RawBodyRequest, _res, buf) => {
      req.rawBody = Buffer.from(buf);
    },
  }),
);

app.get('/healthz', (_req, res) => {
  res.json({ status: 'ok', service: 'payment-service' });
});

app.post('/api/payments/webhook', async (req: RawBodyRequest, res) => {
  const sigHeader = typeof req.headers['x-signature'] === 'string' ? req.headers['x-signature'] : undefined;
  const rawBody = req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}), 'utf8');
  const check = verifyPaymentWebhookSignature(rawBody, sigHeader);
  if (!check.valid) {
    res.status(401).json({ error: check.reason });
    return;
  }
  const out = await processPaymentWebhook(req.body);
  if (!out.handled) {
    res.status(404).json({ error: 'Order not found' });
    return;
  }
  res.json({ received: true, duplicate: out.duplicate, order_id: out.orderId, order_status: out.orderStatus });
});

const port = Number(process.env.PAYMENT_SERVICE_PORT || process.env.PORT || 3004);
const server = app.listen(port, '0.0.0.0', () => {
  console.log(JSON.stringify({ service: 'payment-service', event: 'Started', port }));
});

process.once('SIGTERM', () => server.close(() => void pool.end().finally(() => process.exit(0))));

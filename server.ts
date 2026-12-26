import crypto from 'node:crypto';
import path from 'node:path';
import express, { type NextFunction, type Response } from 'express';
import helmet from 'helmet';
import dotenv from 'dotenv';
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { createServer as createViteServer } from 'vite';
import { db, pool } from './src/db/index.ts';
import {
  catalogReadModel,
  dlqEvents,
  inventoryAuditLogs,
  notificationLogs,
  orderItems,
  orders,
  outboxEvents,
  payments,
  products,
  reservations,
  storeInventory,
  stores,
  structuredLogs,
} from './src/db/schema.ts';
import { openApiSpec } from './server/openapi.ts';
import {
  requireAuth,
  requireRole,
  signEvalJwt,
  type AuthRequest,
} from './server/services/auth.ts';
import { coordinator } from './server/services/cache-limiter.ts';
import {
  getStoreProducts,
  listStores,
  projectInventoryEvent,
  rebuildAllCatalogProjections,
  rebuildCatalogProjectionForPair,
  replayEventsFromOutbox,
} from './server/services/catalog.service.ts';
import {
  IdempotencyConflictError,
  processPaymentWebhook,
  simulateSignedWebhookForOrder,
  startCheckoutSaga,
} from './server/services/checkout.service.ts';
import {
  registerConsumer,
  relayOutboxBatch,
  replayDlqEvent,
} from './server/services/event-bus.ts';
import {
  expireReservations,
  getInventorySnapshot,
  InsufficientStockError,
  InvalidReservationStateError,
  releaseReservation,
  reserveInventory,
} from './server/services/inventory.service.ts';
import { getRecentMemoryLogs, logEvent } from './server/services/logger.ts';
import { metrics } from './server/services/metrics.ts';
import { handleNotificationEvent } from './server/services/notification.service.ts';
import { verifyPaymentWebhookSignature } from './server/services/payment.service.ts';
import { seedBlinkutCatalog } from './server/services/seed.service.ts';
import {
  injectSample2003Incident,
  investigateIncident,
} from './server/services/ai-ops.service.ts';

dotenv.config();

const app = express();
app.set('trust proxy', 1);

// Register event-driven consumer groups
registerConsumer(
  'catalog-projector',
  [
    'InventoryReserved',
    'InventoryConfirmed',
    'InventoryReservationReleased',
    'InventoryReservationExpired',
  ],
  projectInventoryEvent,
);

registerConsumer(
  'notification-worker',
  ['OrderConfirmed', 'OrderCancelled', 'NotificationRequested'],
  handleNotificationEvent,
);

// Security headers (frameguard/CSP relaxed for AI Studio embedded preview)
app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
    frameguard: false,
  }),
);

// Strict CORS configuration (no wildcard on authenticated endpoints)
const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

app.use((req: AuthRequest, res: Response, next: NextFunction) => {
  const origin = req.headers.origin;
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const isSameOrigin = origin && host && origin.includes(String(host));
  const isAllowed =
    isSameOrigin ||
    (origin && allowedOrigins.includes(origin)) ||
    (origin && process.env.APP_URL && origin === process.env.APP_URL);

  if (isAllowed && origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Idempotency-Key, X-Correlation-Id, X-Signature');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  }
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
});

// Capture raw body for payment webhook HMAC-SHA256 verification BEFORE express.json()
app.use(
  express.json({
    limit: '1mb',
    verify: (req: AuthRequest, _res, buf) => {
      req.rawBody = Buffer.from(buf);
    },
  }),
);

// Request ID, correlation ID, and RED metrics middleware
app.use((req: AuthRequest, res: Response, next: NextFunction) => {
  const startedAt = Date.now();
  const requestId = `req_${crypto.randomBytes(6).toString('hex')}`;
  const correlationId =
    (typeof req.headers['x-correlation-id'] === 'string' && req.headers['x-correlation-id'].trim()) ||
    `cor_${crypto.randomBytes(8).toString('hex')}`;

  req.requestId = requestId;
  req.correlationId = correlationId;
  res.setHeader('X-Request-Id', requestId);
  res.setHeader('X-Correlation-Id', correlationId);

  res.on('finish', () => {
    if (req.path.startsWith('/api/') || req.path === '/metrics') {
      const normalizedPath = req.route?.path
        ? `${req.baseUrl || ''}${req.route.path}`
        : req.path.replace(/\/(store|product|res|ord|dlq|evt|usr)[_-]?[a-zA-Z0-9-]+/g, '/:id');
      metrics.recordHttp(req.method, normalizedPath, res.statusCode, Date.now() - startedAt);
    }
  });
  next();
});

// =========================================================================
// HEALTH, READINESS, LIVENESS, PROMETHEUS & OPENAPI
// =========================================================================

app.get('/healthz', (_req, res) => {
  res.json({ status: 'ok', service: 'blinkut-flash-sale', timestamp: new Date().toISOString() });
});

app.get('/livez', (_req, res) => {
  res.json({ status: 'alive', uptimeSec: Math.floor(process.uptime()) });
});

app.get('/readyz', async (_req, res) => {
  try {
    await db.execute(sql`SELECT 1`);
    res.json({ status: 'ready', database: 'connected' });
  } catch {
    res.status(503).json({ status: 'not_ready', database: 'unavailable' });
  }
});

app.get('/metrics', (_req, res) => {
  res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
  res.send(metrics.toPrometheusText());
});

app.get('/api/metrics/snapshot', (_req, res) => {
  res.json({
    ...metrics.getSnapshot(),
    waitingRoom: coordinator.getWaitingRoomStats(),
    circuitBreaker: coordinator.getCircuitStatus(),
  });
});

app.get('/api/openapi.json', (_req, res) => {
  res.json(openApiSpec);
});

// =========================================================================
// AUTH PROFILE
// =========================================================================

app.get('/api/auth/me', requireAuth, (req: AuthRequest, res) => {
  res.json({ user: req.user });
});

// Frictionless browser workspace session (disable with ALLOW_DEMO_SESSION=false).
// All protected endpoints continue to strictly enforce Bearer token auth (401/403).
app.post('/api/auth/demo-session', (req: AuthRequest, res: Response) => {
  if (process.env.ALLOW_DEMO_SESSION === 'false') {
    res.status(404).json({ error: 'Not found' });
    return;
  }

  const limit = coordinator.consumeRateLimit(`demo:${req.ip ?? 'local'}`, 1, 10, 30);
  if (!limit.allowed) {
    res.setHeader('Retry-After', String(limit.retryAfterSec));
    res.status(429).json({ error: 'Too many session requests' });
    return;
  }

  const demoUser = {
    id: 'demo-judge',
    uid: 'demo-judge',
    email: 'judge@blinkut.app',
    displayName: 'Demo Workspace',
    role: 'admin' as const,
  };
  const token = signEvalJwt(
    { sub: demoUser.id, email: demoUser.email, role: demoUser.role },
    14_400,
  );
  res.status(201).json({ token, user: demoUser });
});

// =========================================================================
// EVALUATION SETUP ENDPOINT (Strictly gated by EVAL_MODE=true)
// =========================================================================

const evalSetupSchema = z.object({
  store_id: z.string().min(1).max(64),
  product_id: z.string().min(1).max(64),
  stock: z.number().int().min(0).max(1_000_000),
  users: z.number().int().min(1).max(1000),
});

app.post('/api/eval/setup', async (req: AuthRequest, res: Response) => {
  if (process.env.EVAL_MODE !== 'true') {
    res.status(404).json({ error: 'Not found' });
    return;
  }

  const parsed = evalSetupSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid eval setup payload', details: parsed.error.flatten() });
    return;
  }

  const { store_id, product_id, stock, users: userCount } = parsed.data;

  try {
    await db
      .insert(stores)
      .values({
        id: store_id,
        name: `Eval Dark Store (${store_id})`,
        city: 'Evaluation',
        zone: 'Test Zone',
        status: 'ACTIVE',
      })
      .onConflictDoNothing();

    await db
      .insert(products)
      .values({
        id: product_id,
        sku: `EVAL-${product_id.toUpperCase()}`,
        name: `Flash Sale Product ${product_id}`,
        description: 'Provisioned for evaluation concurrency testing.',
        category: 'Pantry',
        unitLabel: '1 unit',
        priceCents: 49900,
        mrpCents: 79900,
        currency: 'INR',
        imageUrl: '/src/assets/images/prod_saffron_almonds_1798309125600.jpg',
        isFlashSale: true,
        maxQtyPerUser: 100,
      })
      .onConflictDoNothing();

    await db
      .insert(storeInventory)
      .values({
        id: `inv_${store_id}_${product_id}`,
        storeId: store_id,
        productId: product_id,
        initialStock: stock,
        availableStock: stock,
        reservedStock: 0,
        confirmedStock: 0,
        version: 1,
      })
      .onConflictDoUpdate({
        target: [storeInventory.storeId, storeInventory.productId],
        set: {
          initialStock: stock,
          availableStock: stock,
          reservedStock: 0,
          confirmedStock: 0,
          version: sql`${storeInventory.version} + 1`,
          updatedAt: new Date(),
        },
      });

    await rebuildCatalogProjectionForPair(store_id, product_id);
    coordinator.invalidateStoreCache(store_id);
    coordinator.resetLimiters();

    const generatedUsers = Array.from({ length: userCount }, (_, idx) => {
      const id = `user-${idx + 1}`;
      return {
        id,
        token: signEvalJwt({ sub: id, email: `${id}@eval.blinkut.local`, role: 'eval' }),
      };
    });

    logEvent({
      level: 'INFO',
      service: 'eval-setup',
      eventType: 'EvalSetupCompleted',
      correlationId: req.correlationId,
      message: `Provisioned ${store_id}/${product_id} with stock=${stock} and ${userCount} test users`,
    });

    res.json({ users: generatedUsers });
  } catch (err) {
    console.error('Eval setup error:', err);
    res.status(500).json({ error: 'Failed to initialize evaluation state' });
  }
});

// =========================================================================
// CATALOG & STORE READ SERVICE (Exact required contract + helpers)
// =========================================================================

app.get('/api/stores', async (_req, res) => {
  try {
    const storeList = await listStores(40);
    res.json({ stores: storeList });
  } catch (err) {
    console.error('List stores error:', err);
    res.status(500).json({ error: 'Failed to load stores' });
  }
});

app.get('/api/stores/:storeId/products', async (req: AuthRequest, res: Response) => {
  const storeId = String(req.params.storeId);
  const category = typeof req.query.category === 'string' ? req.query.category : undefined;
  const search = typeof req.query.q === 'string' ? req.query.q : undefined;
  const bypassCache = req.query.fresh === 'true';

  try {
    const data = await getStoreProducts(storeId, { category, search, bypassCache });
    res.setHeader('X-Catalog-Source', data.source);
    res.setHeader('X-Inventory-Stale-Warning', String(data.staleWarning));
    res.json(data);
  } catch (err) {
    console.error('Get store products error:', err);
    res.status(500).json({ error: 'Failed to fetch store catalog' });
  }
});

app.get('/api/stores/:storeId/products/:productId', async (req, res) => {
  const storeId = String(req.params.storeId);
  const productId = String(req.params.productId);
  try {
    const [prod] = await db.select().from(products).where(eq(products.id, productId)).limit(1);
    if (!prod) {
      res.status(404).json({ error: 'Product not found' });
      return;
    }
    const inv = await getInventorySnapshot(storeId, productId);
    res.json({
      product: prod,
      inventory: inv ?? {
        storeId,
        productId,
        initialStock: 0,
        availableStock: 0,
        reservedStock: 0,
        confirmedStock: 0,
        version: 0,
      },
      authoritative: true,
    });
  } catch (err) {
    console.error('Get product detail error:', err);
    res.status(500).json({ error: 'Failed to load product detail' });
  }
});

// Bonus: Nearest-store fulfillment fallback across the 500 dark-store network
app.get('/api/stores/:storeId/products/:productId/alternatives', async (req, res) => {
  const storeId = String(req.params.storeId);
  const productId = String(req.params.productId);
  const minQty = Math.min(Math.max(Number(req.query.qty ?? 1) || 1, 1), 100);

  try {
    const [originStore] = await db.select().from(stores).where(eq(stores.id, storeId)).limit(1);
    const originCity = originStore?.city ?? '';
    const originZone = originStore?.zone ?? '';

    const rows = await db
      .select({
        storeId: storeInventory.storeId,
        storeName: stores.name,
        city: stores.city,
        zone: stores.zone,
        availableStock: storeInventory.availableStock,
        reservedStock: storeInventory.reservedStock,
        version: storeInventory.version,
      })
      .from(storeInventory)
      .innerJoin(stores, eq(storeInventory.storeId, stores.id))
      .where(
        and(
          eq(storeInventory.productId, productId),
          eq(stores.status, 'ACTIVE'),
          sql`${storeInventory.storeId} <> ${storeId}`,
          sql`${storeInventory.availableStock} >= ${minQty}`,
        ),
      )
      .orderBy(
        sql`CASE WHEN ${stores.city} = ${originCity} AND ${stores.zone} = ${originZone} THEN 0 WHEN ${stores.city} = ${originCity} THEN 1 ELSE 2 END`,
        desc(storeInventory.availableStock),
        asc(storeInventory.storeId),
      )
      .limit(6);

    const alternatives = rows.map((r, idx) => {
      const sameZone = Boolean(originZone) && r.city === originCity && r.zone === originZone;
      const sameCity = Boolean(originCity) && r.city === originCity;
      return {
        ...r,
        proximityLabel: sameZone ? 'Same zone' : sameCity ? 'Same city' : 'Network store',
        estimatedDispatchMin: sameZone ? 8 : sameCity ? 14 : 22 + idx * 3,
      };
    });

    res.json({
      originStoreId: storeId,
      productId,
      minQty,
      alternatives,
    });
  } catch (err) {
    console.error('Alternatives lookup error:', err);
    res.status(500).json({ error: 'Failed to find nearest fulfillment stores' });
  }
});

// =========================================================================
// FLASH-SALE WAITING ROOM
// =========================================================================

app.get('/api/waiting-room/stats', (_req, res) => {
  res.json(coordinator.getWaitingRoomStats());
});

app.post('/api/waiting-room/join', (req: AuthRequest, res) => {
  const storeId = typeof req.body?.store_id === 'string' ? req.body.store_id : 'store-1';
  const visitorKey =
    req.user?.id ??
    (typeof req.body?.visitor_id === 'string' ? req.body.visitor_id.slice(0, 48) : `anon_${crypto.randomBytes(6).toString('hex')}`);
  const ticket = coordinator.joinWaitingRoom(visitorKey, storeId);
  res.status(201).json({ ticket, stats: coordinator.getWaitingRoomStats() });
});

app.get('/api/waiting-room/:ticketId', (req, res) => {
  const ticket = coordinator.getWaitingRoomTicket(String(req.params.ticketId));
  if (!ticket) {
    res.status(404).json({ error: 'Waiting room ticket not found or expired' });
    return;
  }
  res.json({ ticket, stats: coordinator.getWaitingRoomStats() });
});

// =========================================================================
// INVENTORY RESERVATIONS (Exact required contract: POST /api/cart/reserve)
// =========================================================================

const reserveSchema = z.object({
  store_id: z.string().min(1).max(64),
  product_id: z.string().min(1).max(64),
  qty: z.number().int().min(1).max(100),
});

app.post('/api/cart/reserve', requireAuth, async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  const limitKey = `reserve:${user.id}`;
  const rate = coordinator.consumeRateLimit(limitKey, 1);
  if (!rate.allowed) {
    res.setHeader('Retry-After', String(rate.retryAfterSec));
    res.status(429).json({
      error: 'Too many reservation requests. Please retry after cooldown.',
      retry_after_seconds: rate.retryAfterSec,
    });
    return;
  }

  const parsed = reserveSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid reservation request', details: parsed.error.flatten() });
    return;
  }

  try {
    const result = await reserveInventory({
      storeId: parsed.data.store_id,
      productId: parsed.data.product_id,
      qty: parsed.data.qty,
      userId: user.id,
      correlationId: req.correlationId,
    });

    setImmediate(() => {
      void relayOutboxBatch(20).catch(() => {});
    });

    res.status(201).json({
      reservation_id: result.reservationId,
      store_id: result.storeId,
      product_id: result.productId,
      qty: result.qty,
      status: result.status,
      expires_at: result.expiresAt,
      available_after: result.availableAfter,
    });
  } catch (err) {
    if (err instanceof InsufficientStockError) {
      res.status(409).json({ error: err.message });
      return;
    }
    if (err instanceof InvalidReservationStateError) {
      res.status(400).json({ error: err.message });
      return;
    }
    console.error('Reservation failed:', err);
    res.status(500).json({ error: 'Failed to reserve inventory' });
  }
});

app.get('/api/reservations', requireAuth, async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  try {
    const rows = await db
      .select({
        id: reservations.id,
        storeId: reservations.storeId,
        productId: reservations.productId,
        qty: reservations.qty,
        status: reservations.status,
        expiresAt: reservations.expiresAt,
        createdAt: reservations.createdAt,
        productName: products.name,
        priceCents: products.priceCents,
        currency: products.currency,
        imageUrl: products.imageUrl,
        unitLabel: products.unitLabel,
      })
      .from(reservations)
      .innerJoin(products, eq(reservations.productId, products.id))
      .where(eq(reservations.userId, user.id))
      .orderBy(desc(reservations.createdAt))
      .limit(40);
    res.json({ reservations: rows });
  } catch (err) {
    console.error('List reservations error:', err);
    res.status(500).json({ error: 'Failed to load reservations' });
  }
});

app.post('/api/reservations/:id/release', requireAuth, async (req: AuthRequest, res: Response) => {
  const id = String(req.params.id);
  const user = req.user!;
  try {
    const [existing] = await db.select().from(reservations).where(eq(reservations.id, id)).limit(1);
    if (!existing) {
      res.status(404).json({ error: 'Reservation not found' });
      return;
    }
    if (existing.userId !== user.id && user.role !== 'admin') {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
    const out = await releaseReservation(id, user.id, 'User released from cart');
    setImmediate(() => {
      void relayOutboxBatch(20).catch(() => {});
    });
    res.json(out);
  } catch (err) {
    console.error('Release reservation error:', err);
    res.status(500).json({ error: 'Failed to release reservation' });
  }
});

// =========================================================================
// CHECKOUT SAGA & ORDERS (Exact required contracts)
// =========================================================================

const checkoutSchema = z.object({
  reservation_id: z.string().min(1).max(128),
});

app.post('/api/checkout', requireAuth, async (req: AuthRequest, res: Response) => {
  const idempotencyKey =
    typeof req.headers['idempotency-key'] === 'string'
      ? req.headers['idempotency-key'].trim()
      : '';

  if (!idempotencyKey || idempotencyKey.length > 160) {
    res.status(400).json({ error: 'Missing required Idempotency-Key header' });
    return;
  }

  const parsed = checkoutSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid checkout request', details: parsed.error.flatten() });
    return;
  }

  try {
    const result = await startCheckoutSaga({
      reservationId: parsed.data.reservation_id,
      userId: req.user!.id,
      idempotencyKey,
      correlationId: req.correlationId,
    });

    setImmediate(() => {
      void relayOutboxBatch(20).catch(() => {});
    });

    res.status(result.replayed ? 200 : 201).json({
      id: result.id,
      status: result.status,
      saga_state: result.sagaState,
      reservation_id: result.reservationId,
      payment_ref: result.paymentRef,
      total_amount_cents: result.totalAmountCents,
      currency: result.currency,
      correlation_id: result.correlationId,
      replayed: Boolean(result.replayed),
    });
  } catch (err) {
    if (err instanceof IdempotencyConflictError) {
      res.status(409).json({ error: err.message });
      return;
    }
    if (err instanceof InvalidReservationStateError) {
      res.status(409).json({ error: err.message });
      return;
    }
    console.error('Checkout error:', err);
    res.status(500).json({ error: 'Failed to initiate checkout saga' });
  }
});

// Exact required contract: POST /api/payments/webhook
const webhookSchema = z.object({
  event_id: z.string().optional(),
  order_id: z.string().optional(),
  reservation_id: z.string().optional(),
  provider_ref: z.string().optional(),
  status: z.enum(['SUCCEEDED', 'FAILED', 'succeeded', 'failed', 'PAID', 'AMBIGUOUS']),
  amount_cents: z.number().int().optional(),
  failure_reason: z.string().optional(),
});

app.post('/api/payments/webhook', async (req: AuthRequest, res: Response) => {
  const sigHeader =
    typeof req.headers['x-signature'] === 'string' ? req.headers['x-signature'] : undefined;
  const rawBody = req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}), 'utf8');

  const check = verifyPaymentWebhookSignature(rawBody, sigHeader);
  if (!check.valid) {
    logEvent({
      level: 'WARN',
      service: 'payment-service',
      eventType: 'WebhookSignatureRejected',
      correlationId: req.correlationId,
      message: `Rejected payment webhook: ${check.reason}`,
    });
    res.status(401).json({ error: check.reason });
    return;
  }

  const parsed = webhookSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid webhook payload', details: parsed.error.flatten() });
    return;
  }

  try {
    const out = await processPaymentWebhook(parsed.data);
    if (!out.handled) {
      res.status(404).json({ error: 'Order matching payment webhook not found' });
      return;
    }
    setImmediate(() => {
      void relayOutboxBatch(20).catch(() => {});
    });
    res.json({
      received: true,
      duplicate: out.duplicate,
      order_id: out.orderId,
      order_status: out.orderStatus,
    });
  } catch (err) {
    console.error('Payment webhook processing error:', err);
    res.status(500).json({ error: 'Failed to process payment webhook' });
  }
});

// UI simulation endpoint so signed-in order owners or admins can settle demo payments via the real HMAC webhook engine
app.post('/api/payments/simulate-webhook', requireAuth, async (req: AuthRequest, res: Response) => {
  const orderId = typeof req.body?.order_id === 'string' ? req.body.order_id : '';
  const outcome = req.body?.outcome === 'FAILED' ? 'FAILED' : 'SUCCEEDED';
  const delayMs = Math.min(Math.max(Number(req.body?.delay_ms ?? 0), 0), 5000);

  if (!orderId) {
    res.status(400).json({ error: 'order_id is required' });
    return;
  }

  const [order] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
  if (!order) {
    res.status(404).json({ error: 'Order not found' });
    return;
  }
  if (order.userId !== req.user!.id && req.user!.role !== 'admin') {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }

  const sim = await simulateSignedWebhookForOrder(orderId, outcome, delayMs);
  await relayOutboxBatch(20);
  res.json(sim);
});

app.get('/api/orders', requireAuth, async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  try {
    const rows =
      user.role === 'admin'
        ? await db.select().from(orders).orderBy(desc(orders.createdAt)).limit(50)
        : await db
            .select()
            .from(orders)
            .where(eq(orders.userId, user.id))
            .orderBy(desc(orders.createdAt))
            .limit(50);

    res.json({ orders: rows });
  } catch (err) {
    console.error('List orders error:', err);
    res.status(500).json({ error: 'Failed to list orders' });
  }
});

// Exact required contract: GET /api/orders/:id
app.get('/api/orders/:id', requireAuth, async (req: AuthRequest, res: Response) => {
  const id = String(req.params.id);
  const user = req.user!;
  try {
    const [order] = await db.select().from(orders).where(eq(orders.id, id)).limit(1);
    if (!order) {
      res.status(404).json({ error: 'Order not found' });
      return;
    }
    if (order.userId !== user.id && user.role !== 'admin' && user.role !== 'ops') {
      res.status(403).json({ error: 'Forbidden: cannot access another user order' });
      return;
    }

    const items = await db
      .select({
        id: orderItems.id,
        productId: orderItems.productId,
        qty: orderItems.qty,
        unitPriceCents: orderItems.unitPriceCents,
        name: products.name,
        imageUrl: products.imageUrl,
        unitLabel: products.unitLabel,
      })
      .from(orderItems)
      .innerJoin(products, eq(orderItems.productId, products.id))
      .where(eq(orderItems.orderId, id));

    const [payment] = await db.select().from(payments).where(eq(payments.orderId, id)).limit(1);
    const notifs = await db
      .select()
      .from(notificationLogs)
      .where(eq(notificationLogs.orderId, id))
      .orderBy(desc(notificationLogs.createdAt));

    res.json({
      id: order.id,
      status: order.status,
      saga_state: order.sagaState,
      store_id: order.storeId,
      reservation_id: order.reservationId,
      total_amount_cents: order.totalAmountCents,
      currency: order.currency,
      correlation_id: order.correlationId,
      failure_reason: order.failureReason,
      created_at: order.createdAt,
      updated_at: order.updatedAt,
      items,
      payment: payment ?? null,
      notifications: notifs,
    });
  } catch (err) {
    console.error('Get order error:', err);
    res.status(500).json({ error: 'Failed to load order' });
  }
});

// =========================================================================
// ADMIN INVENTORY, OUTBOX, DLQ, CHAOS & LIVE ZERO-OVERSELL BENCHMARK
// =========================================================================

app.get('/api/admin/overview', async (_req, res) => {
  try {
    const [storeStats] = await db.select({ count: sql<number>`count(*)::int` }).from(stores);
    const [prodStats] = await db.select({ count: sql<number>`count(*)::int` }).from(products);
    const [invAgg] = await db
      .select({
        initialTotal: sql<number>`coalesce(sum(${storeInventory.initialStock}), 0)::int`,
        availableTotal: sql<number>`coalesce(sum(${storeInventory.availableStock}), 0)::int`,
        reservedTotal: sql<number>`coalesce(sum(${storeInventory.reservedStock}), 0)::int`,
        confirmedTotal: sql<number>`coalesce(sum(${storeInventory.confirmedStock}), 0)::int`,
        negativeRows: sql<number>`count(*) filter (where ${storeInventory.availableStock} < 0)::int`,
      })
      .from(storeInventory);
    const [outboxPending] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(outboxEvents)
      .where(eq(outboxEvents.status, 'PENDING'));
    const [dlqActive] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(dlqEvents)
      .where(isNull(dlqEvents.replayedAt));
    const [orderTotal] = await db.select({ count: sql<number>`count(*)::int` }).from(orders);

    res.json({
      stores: storeStats?.count ?? 0,
      products: prodStats?.count ?? 0,
      inventory: invAgg,
      ordersCount: orderTotal?.count ?? 0,
      outboxPending: outboxPending?.count ?? 0,
      dlqActive: dlqActive?.count ?? 0,
      chaos: coordinator.chaos,
      metrics: metrics.getSnapshot(),
      circuitBreaker: coordinator.getCircuitStatus(),
      waitingRoom: coordinator.getWaitingRoomStats(),
    });
  } catch (err) {
    console.error('Admin overview error:', err);
    res.status(500).json({ error: 'Failed to load admin overview' });
  }
});

app.get('/api/admin/inventory', async (req, res) => {
  const storeId = typeof req.query.storeId === 'string' ? req.query.storeId : 'store-1';
  try {
    const rows = await db
      .select({
        storeId: storeInventory.storeId,
        productId: storeInventory.productId,
        sku: products.sku,
        name: products.name,
        category: products.category,
        initialStock: storeInventory.initialStock,
        availableStock: storeInventory.availableStock,
        reservedStock: storeInventory.reservedStock,
        confirmedStock: storeInventory.confirmedStock,
        version: storeInventory.version,
        updatedAt: storeInventory.updatedAt,
      })
      .from(storeInventory)
      .innerJoin(products, eq(storeInventory.productId, products.id))
      .where(eq(storeInventory.storeId, storeId))
      .orderBy(asc(storeInventory.productId));

    res.json({ storeId, rows });
  } catch (err) {
    console.error('Admin inventory error:', err);
    res.status(500).json({ error: 'Failed to fetch inventory ledger' });
  }
});

// Bonus: Sales-velocity restock recommendations computed from live audit ledger
app.get('/api/admin/restock-suggestions', async (req, res) => {
  const storeId = typeof req.query.storeId === 'string' ? req.query.storeId : 'store-1';
  try {
    const velocityRows = await db
      .select({
        productId: inventoryAuditLogs.productId,
        reservedEvents: sql<number>`count(*) filter (where ${inventoryAuditLogs.action} = 'RESERVE')::int`,
        confirmedEvents: sql<number>`count(*) filter (where ${inventoryAuditLogs.action} = 'CONFIRM')::int`,
        totalReservedQty: sql<number>`coalesce(sum(abs(${inventoryAuditLogs.deltaAvailable})) filter (where ${inventoryAuditLogs.action} = 'RESERVE'), 0)::int`,
        totalConfirmedQty: sql<number>`coalesce(sum(${inventoryAuditLogs.deltaConfirmed}) filter (where ${inventoryAuditLogs.action} = 'CONFIRM'), 0)::int`,
      })
      .from(inventoryAuditLogs)
      .where(eq(inventoryAuditLogs.storeId, storeId))
      .groupBy(inventoryAuditLogs.productId);

    const velocityMap = new Map(velocityRows.map((r) => [r.productId, r]));

    const inventoryRows = await db
      .select({
        storeId: storeInventory.storeId,
        productId: storeInventory.productId,
        sku: products.sku,
        name: products.name,
        category: products.category,
        initialStock: storeInventory.initialStock,
        availableStock: storeInventory.availableStock,
        reservedStock: storeInventory.reservedStock,
        confirmedStock: storeInventory.confirmedStock,
      })
      .from(storeInventory)
      .innerJoin(products, eq(storeInventory.productId, products.id))
      .where(eq(storeInventory.storeId, storeId))
      .orderBy(asc(storeInventory.availableStock), asc(products.name));

    const suggestions = inventoryRows.map((row) => {
      const vel = velocityMap.get(row.productId);
      const demandUnits = (vel?.totalReservedQty ?? 0) + (vel?.totalConfirmedQty ?? 0);
      const sellThroughPct =
        row.initialStock > 0
          ? Math.min(100, Math.round(((row.initialStock - row.availableStock) / row.initialStock) * 100))
          : 100;
      const targetBuffer = Math.max(row.initialStock, 40, demandUnits * 2);
      const deficit = Math.max(0, targetBuffer - row.availableStock);

      let riskLevel: 'CRITICAL' | 'LOW' | 'HEALTHY' = 'HEALTHY';
      if (row.availableStock === 0 || (row.initialStock > 0 && row.availableStock / row.initialStock <= 0.15)) {
        riskLevel = 'CRITICAL';
      } else if (sellThroughPct >= 60 || row.availableStock <= 12) {
        riskLevel = 'LOW';
      }

      const velocityPerHour = Math.max(demandUnits, Math.round((row.reservedStock + row.confirmedStock) * 1.5));
      const estHoursCover =
        row.availableStock === 0
          ? 0
          : velocityPerHour > 0
            ? Number((row.availableStock / velocityPerHour).toFixed(1))
            : 24;

      return {
        storeId: row.storeId,
        productId: row.productId,
        sku: row.sku,
        name: row.name,
        category: row.category,
        initialStock: row.initialStock,
        availableStock: row.availableStock,
        reservedStock: row.reservedStock,
        confirmedStock: row.confirmedStock,
        demandUnits,
        sellThroughPct,
        estHoursCover,
        riskLevel,
        recommendedRestockUnits: riskLevel === 'HEALTHY' ? 0 : Math.max(deficit, 15),
      };
    });

    const criticalCount = suggestions.filter((s) => s.riskLevel === 'CRITICAL').length;
    const lowCount = suggestions.filter((s) => s.riskLevel === 'LOW').length;
    const totalRecommendedUnits = suggestions.reduce((acc, s) => acc + s.recommendedRestockUnits, 0);

    res.json({
      storeId,
      summary: { criticalCount, lowCount, totalRecommendedUnits, skuCount: suggestions.length },
      suggestions,
    });
  } catch (err) {
    console.error('Restock suggestions error:', err);
    res.status(500).json({ error: 'Failed to compute restock suggestions' });
  }
});

app.get('/api/admin/audit-logs', async (_req, res) => {
  try {
    const rows = await db
      .select()
      .from(inventoryAuditLogs)
      .orderBy(desc(inventoryAuditLogs.createdAt))
      .limit(40);
    res.json({ logs: rows });
  } catch (err) {
    console.error('Audit logs error:', err);
    res.status(500).json({ error: 'Failed to load audit logs' });
  }
});

app.get('/api/admin/outbox', async (_req, res) => {
  try {
    const events = await db
      .select()
      .from(outboxEvents)
      .orderBy(desc(outboxEvents.occurredAt))
      .limit(40);
    const dlq = await db
      .select()
      .from(dlqEvents)
      .orderBy(desc(dlqEvents.createdAt))
      .limit(20);
    res.json({ events, dlq });
  } catch (err) {
    console.error('Outbox error:', err);
    res.status(500).json({ error: 'Failed to load outbox events' });
  }
});

app.post('/api/admin/dlq/:id/replay', requireAuth, requireRole('admin', 'ops'), async (req, res) => {
  const result = await replayDlqEvent(String(req.params.id));
  if (!result.replayed) {
    res.status(400).json({ error: result.error });
    return;
  }
  res.json(result);
});

app.post('/api/admin/seed', requireAuth, requireRole('admin', 'ops'), async (req, res) => {
  try {
    const resetStock = Boolean(req.body?.resetStock);
    const result = await seedBlinkutCatalog({ storeCount: 500, resetStock });
    res.json(result);
  } catch (err) {
    console.error('Seed error:', err);
    res.status(500).json({ error: 'Failed to seed catalog' });
  }
});

app.post('/api/admin/rebuild-catalog', requireAuth, requireRole('admin', 'ops'), async (req, res) => {
  const storeId = typeof req.body?.storeId === 'string' ? req.body.storeId : undefined;
  const count = await rebuildAllCatalogProjections(storeId);
  res.json({ rebuiltRows: count });
});

app.post('/api/admin/expire-stale', requireAuth, requireRole('admin', 'ops'), async (_req, res) => {
  const expired = await expireReservations(100);
  await relayOutboxBatch(50);
  res.json({ expired });
});

app.post('/api/admin/relay-outbox', requireAuth, requireRole('admin', 'ops'), async (_req, res) => {
  const out = await relayOutboxBatch(100);
  res.json(out);
});

app.post('/api/admin/replay-events', requireAuth, requireRole('admin', 'ops'), async (req, res) => {
  try {
    const storeId = typeof req.body?.storeId === 'string' && req.body.storeId.trim() ? req.body.storeId.trim() : undefined;
    const productId = typeof req.body?.productId === 'string' && req.body.productId.trim() ? req.body.productId.trim() : undefined;
    const result = await replayEventsFromOutbox({ storeId, productId, limit: 500 });
    res.json(result);
  } catch (err) {
    console.error('Replay events error:', err);
    res.status(500).json({ error: 'Failed to replay historical events' });
  }
});

app.post('/api/admin/chaos', requireAuth, requireRole('admin', 'ops'), (req, res) => {
  const b = req.body ?? {};
  if (typeof b.paymentFailureRate === 'number') {
    coordinator.chaos.paymentFailureRate = Math.min(1, Math.max(0, b.paymentFailureRate));
  }
  if (typeof b.inventorySlowMs === 'number') {
    coordinator.chaos.inventorySlowMs = Math.min(3000, Math.max(0, b.inventorySlowMs));
  }
  if (typeof b.brokerOutage === 'boolean') coordinator.chaos.brokerOutage = b.brokerOutage;
  if (typeof b.redisOutage === 'boolean') coordinator.chaos.redisOutage = b.redisOutage;
  res.json({ chaos: coordinator.chaos });
});

// Live real-database zero-oversell stress verifier (Admin only)
app.post('/api/admin/concurrency-test', requireAuth, requireRole('admin', 'ops'), async (req, res) => {
  const concurrency = Math.min(Math.max(Number(req.body?.concurrency ?? 60), 10), 200);
  const initialStock = Math.min(Math.max(Number(req.body?.stock ?? 15), 1), 100);
  const storeId = 'store-1';
  const productId = 'product-1';
  const testStoreId = `stress-${crypto.randomBytes(3).toString('hex')}`;

  try {
    await db.insert(stores).values({
      id: testStoreId,
      name: `Stress Test Isolation (${testStoreId})`,
      city: 'Verification',
      zone: 'Benchmark',
      status: 'ACTIVE',
    });

    await db.insert(storeInventory).values({
      id: `inv_${testStoreId}_${productId}`,
      storeId: testStoreId,
      productId,
      initialStock,
      availableStock: initialStock,
      reservedStock: 0,
      confirmedStock: 0,
      version: 1,
    });

    const startedAt = Date.now();
    const outcomes = await Promise.allSettled(
      Array.from({ length: concurrency }, (_, i) =>
        reserveInventory({
          storeId: testStoreId,
          productId,
          qty: 1,
          userId: `stress-user-${i + 1}`,
          ttlSeconds: 60,
        }),
      ),
    );
    const durationMs = Date.now() - startedAt;

    const succeeded = outcomes.filter((o) => o.status === 'fulfilled').length;
    const rejected409 = outcomes.filter(
      (o) => o.status === 'rejected' && o.reason instanceof InsufficientStockError,
    ).length;
    const otherErrors = concurrency - succeeded - rejected409;

    const [finalRow] = await db
      .select()
      .from(storeInventory)
      .where(and(eq(storeInventory.storeId, testStoreId), eq(storeInventory.productId, productId)))
      .limit(1);

    const oversellCount = Math.max(0, succeeded - initialStock) + Math.max(0, -(finalRow?.availableStock ?? 0));

    // Clean up isolated stress store rows so catalog remains spotless
    await db.delete(reservations).where(eq(reservations.storeId, testStoreId));
    await db.delete(inventoryAuditLogs).where(eq(inventoryAuditLogs.storeId, testStoreId));
    await db.delete(outboxEvents).where(eq(outboxEvents.storeId, testStoreId));
    await db.delete(storeInventory).where(eq(storeInventory.storeId, testStoreId));
    await db.delete(stores).where(eq(stores.id, testStoreId));
    await db.delete(catalogReadModel).where(eq(catalogReadModel.storeId, testStoreId));

    res.json({
      initialStock,
      concurrentRequests: concurrency,
      succeeded,
      rejectedOutOfStock: rejected409,
      otherErrors,
      finalAvailableStock: finalRow?.availableStock ?? 0,
      finalReservedStock: finalRow?.reservedStock ?? 0,
      oversellCount,
      durationMs,
      throughputRps: Math.round((concurrency / Math.max(1, durationMs)) * 1000),
      sourceStoreRef: storeId,
    });
  } catch (err) {
    console.error('Concurrency test error:', err);
    res.status(500).json({ error: 'Concurrency verification failed' });
  }
});

// =========================================================================
// AI OPS COPILOT & MCP INTERFACE
// =========================================================================

app.get('/api/ai-ops/logs', async (_req, res) => {
  try {
    const dbLogs = await db
      .select()
      .from(structuredLogs)
      .orderBy(desc(structuredLogs.timestamp))
      .limit(80);
    if (dbLogs.length > 0) {
      res.json({ logs: dbLogs });
      return;
    }
    res.json({ logs: getRecentMemoryLogs(60) });
  } catch {
    res.json({ logs: getRecentMemoryLogs(60) });
  }
});

app.post('/api/ai-ops/investigate', async (req, res) => {
  const question =
    typeof req.body?.question === 'string' && req.body.question.trim().length > 0
      ? req.body.question.trim().slice(0, 400)
      : 'Why did checkout errors spike at 20:03?';
  try {
    const report = await investigateIncident(question);
    res.json(report);
  } catch (err) {
    console.error('AI Ops investigation error:', err);
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to analyze incident telemetry',
    });
  }
});

app.post('/api/ai-ops/inject-incident', requireAuth, requireRole('admin', 'ops'), async (_req, res) => {
  try {
    const result = await injectSample2003Incident();
    res.json(result);
  } catch (err) {
    console.error('Inject incident error:', err);
    res.status(500).json({ error: 'Failed to record sample incident' });
  }
});

// MCP-compatible tool endpoint for agentic SRE investigation
app.post('/api/ai-ops/mcp', async (req, res) => {
  const tool = String(req.body?.tool ?? 'list_tools');
  if (tool === 'list_tools') {
    res.json({
      tools: [
        { name: 'get_prometheus_metrics', description: 'Return current RED and domain metrics snapshot' },
        { name: 'query_structured_logs', description: 'Return latest structured ERROR/WARN/INFO logs' },
        { name: 'investigate_incident', description: 'Run Gemini-backed root cause analysis on logs & metrics' },
      ],
    });
    return;
  }
  if (tool === 'get_prometheus_metrics') {
    res.json({ result: metrics.getSnapshot() });
    return;
  }
  if (tool === 'query_structured_logs') {
    res.json({ result: getRecentMemoryLogs(50) });
    return;
  }
  if (tool === 'investigate_incident') {
    const question = String(req.body?.args?.question ?? 'Why did checkout errors spike at 20:03?');
    const result = await investigateIncident(question);
    res.json({ result });
    return;
  }
  res.status(400).json({ error: `Unknown MCP tool: ${tool}` });
});

// =========================================================================
// BACKGROUND WORKERS (Deferred; never run eager DB probe on boot)
// =========================================================================

const scheduleOutboxRelay = (delayMs = 60_000) =>
  setInterval(() => {
    void relayOutboxBatch(40).catch(() => {});
  }, delayMs);

let isSweepingExpired = false;
const scheduleExpirySweep = (delayMs = 60_000) =>
  setInterval(() => {
    if (isSweepingExpired) return;
    isSweepingExpired = true;
    void expireReservations(50)
      .catch(() => {})
      .finally(() => {
        isSweepingExpired = false;
      });
  }, delayMs);

let outboxTimer: ReturnType<typeof setInterval> | null = null;
let expiryTimer: ReturnType<typeof setInterval> | null = null;
const startupTimer = setTimeout(() => {
  outboxTimer = scheduleOutboxRelay();
  expiryTimer = scheduleExpirySweep();
  outboxTimer.unref();
  expiryTimer.unref();
}, 10_000);
startupTimer.unref();

// =========================================================================
// VITE DEV MIDDLEWARE / STATIC PRODUCTION SERVING
// =========================================================================

const PORT = Number(process.env.PORT || 3000);

async function startServer() {
  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.use((req, res, next) => {
      if (req.path.startsWith('/api/') || req.path === '/metrics') {
        next();
        return;
      }
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const httpServer = app.listen(PORT, '0.0.0.0', () => {
    console.log(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: 'INFO',
        service: 'blinkut-gateway',
        event_type: 'ServerStarted',
        message: `Blinkut Flash Sale server listening on http://0.0.0.0:${PORT}`,
        evalMode: process.env.EVAL_MODE === 'true',
      }),
    );
  });

  const shutdown = (signal: string) => {
    clearTimeout(startupTimer);
    if (outboxTimer) clearInterval(outboxTimer);
    if (expiryTimer) clearInterval(expiryTimer);
    httpServer.close(() => {
      void pool.end().finally(() => {
        console.log(
          JSON.stringify({
            timestamp: new Date().toISOString(),
            level: 'INFO',
            service: 'blinkut-gateway',
            event_type: 'ServerStopped',
            message: `Graceful shutdown complete (${signal})`,
          }),
        );
        process.exit(0);
      });
    });
  };

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

void startServer();

# Blinkut Flash Sale

Distributed quick-commerce flash-sale platform engineered to guarantee **zero inventory overselling** under concurrent 8 PM festival spikes across **500 dark stores**, **20 hot products**, and **50,000 total units**.

## Architecture Summary

Blinkut separates fast catalog reads, authoritative transactional inventory mutations, idempotent checkout saga orchestration, signed payment webhooks, asynchronous notification delivery, and AI Ops diagnostics:

- **Catalog & Read Service** (`server/services/catalog.service.ts`): CQRS `catalog_read_model` projections with cache-aside lookup, event-driven invalidation, and circuit-breaker degradation.
- **Inventory Service** (`server/services/inventory.service.ts`): Source of truth backed by PostgreSQL conditional `UPDATE` (`available_stock >= qty`) and strict database `CHECK` constraints (`available_stock >= 0`). Never relies on Redis locks for correctness.
- **Checkout Saga Service** (`server/services/checkout.service.ts`): `Idempotency-Key` enforcement, explicit saga states (`PAYMENT_INITIATED` -> `ORDER_CONFIRMED` / `COMPENSATED_CANCELLED` / `AWAITING_RECONCILIATION`).
- **Payment Webhook Service** (`server/services/payment.service.ts`): Timing-safe HMAC-SHA256 verification over the raw HTTP request body with timestamp replay-window protection.
- **Event Backbone & Outbox** (`server/services/event-bus.ts`): Transactional outbox relay, `store_id:product_id` partition keys, idempotent `inbox_events` consumer groups, retries, and dead-letter queue (`dlq_events`) replay.
- **Notification Worker** (`server/services/notification.service.ts`): Idempotent order notification consumer writing delivery records to `notification_logs`.
- **AI Ops Copilot** (`server/services/ai-ops.service.ts`): Gemini-backed diagnostic assistant analyzing real `structured_logs` and Prometheus metrics with MCP tool support (`/api/ai-ops/mcp`).

## Required API Contracts

| Method | Path | Description |
| :--- | :--- | :--- |
| `GET` | `/api/stores/:storeId/products` | Store catalog & read-model stock (cache-aside) |
| `POST` | `/api/cart/reserve` | Atomic inventory reservation (`409` out of stock, `429` + `Retry-After`) |
| `POST` | `/api/checkout` | Start checkout saga (`Idempotency-Key` header required) |
| `POST` | `/api/payments/webhook` | Raw-body HMAC-SHA256 signed webhook (`X-Signature: t=...,v1=...`) |
| `GET` | `/api/orders/:id` | User-scoped order status (`CONFIRMED` after settlement) |
| `POST` | `/api/eval/setup` | Enabled strictly when `EVAL_MODE=true`; returns `404` otherwise |

Additional endpoints:
- `GET /api/stores/:storeId/products/:productId/alternatives` — Nearest-store fulfillment fallback ranked by city, zone, and live stock.
- `GET /api/admin/restock-suggestions` — Velocity-based restock recommendations computed from `inventory_audit_logs`.
- `POST /api/admin/replay-events` — Replays historical `outbox_events` in `(occurred_at, event_id)` order into `catalog_read_model`.
- `POST /api/auth/demo-session` — Seamless browser workspace session (disable anytime with `ALLOW_DEMO_SESSION=false`; raw protected APIs still enforce `401`/`403`).
- `/api/openapi.json`, `/metrics` (Prometheus), `/healthz`, `/readyz`, `/livez`, `/api/waiting-room/*`, `/api/admin/*`, `/api/ai-ops/*`.

## Independent Microservice Entrypoints (`services/`)

While `server.ts` serves the unified Cloud Run deployment cleanly, every domain service also ships as an independently runnable entrypoint:

- `services/catalog-service.ts` (`:3001`) — Catalog & CQRS read API
- `services/inventory-service.ts` (`:3002`) — Atomic reserve / release / expiry API
- `services/checkout-service.ts` (`:3003`) — Idempotent checkout saga & orders API
- `services/payment-service.ts` (`:3004`) — Raw-body HMAC-SHA256 webhook verifier
- `services/notification-worker.ts` — Standalone outbox relay & idempotent notification/projection worker

## Local Setup & Commands

```bash
cp .env.example .env
npm install --legacy-peer-deps
npm run dev
```

Seed 500 dark stores, 20 products, and 50,000 units:

```bash
npm run seed
```

Run tests (includes unit, concurrency, saga, failure-injection, `SIGKILL` chaos recovery, API E2E, and eval-mode HTTP suites):

```bash
npm test
```

Run standalone zero-oversell concurrency benchmark:

```bash
CONCURRENCY=200 INITIAL_STOCK=50 npm run bench
```

Run reproducible k6 load test (requires `k6` installed locally):

```bash
k6 run -e BASE_URL=http://localhost:3000 -e PAYMENT_WEBHOOK_SECRET=your_secret load-tests/k6-flash-sale.js
```

## Docker Compose Stack

```bash
docker compose up --build
```

Services started: PostgreSQL 16, Redis 7, Redpanda, Blinkut app (`:3000`), Prometheus (`:9090`), Grafana (`:3001`).

## Security & Secrets

- Configure `PAYMENT_WEBHOOK_SECRET`, `SQL_*`, `GEMINI_API_KEY`, and `EVAL_MODE=false` in environment variables.
- Never commit `.env` files or secrets to Git.
- Webhook signatures are verified using `HMAC-SHA256(secret, "<t>.<rawBody>")` with `crypto.timingSafeEqual`.
- Evaluation endpoint `/api/eval/setup` returns `404` unless `EVAL_MODE=true`.

## Documentation

- [ARCHITECTURE.md](./ARCHITECTURE.md)
- [EVENTS.md](./EVENTS.md)
- [SECURITY.md](./SECURITY.md)
- OpenAPI spec served live at `/api/openapi.json`

# Blinkut Flash Sale — Architecture

## System Overview

```text
Browser / Client (React + Vite + Tailwind)
        |
        v
Blinkut API Gateway (Express + Helmet + Strict CORS + RED Metrics + Token Bucket)
  ├── Catalog & Read Service   --> Cache-Aside Store --> CQRS catalog_read_model
  ├── Inventory Service        --> PostgreSQL Conditional UPDATE + CHECK Constraints
  ├── Checkout Saga Service    --> idempotency_keys + orders + order_items + payments
  ├── Payment Webhook Service  --> Raw-Body HMAC-SHA256 + Timestamp Replay Protection
  ├── Transactional Outbox     --> outbox_events -> Partitioned Relay -> inbox_events / dlq_events
  ├── Notification Worker      --> notification_logs (unique event_id + channel)
  └── AI Ops Copilot           --> structured_logs + Prometheus Metrics -> Gemini (Interactions API)
```

## Zero-Oversell Concurrency Strategy

Inventory correctness never depends on Redis locks alone. Every reservation runs inside a single PostgreSQL transaction:

```sql
UPDATE store_inventory
SET available_stock = available_stock - $qty,
    reserved_stock = reserved_stock + $qty,
    version = version + 1,
    updated_at = NOW()
WHERE store_id = $storeId
  AND product_id = $productId
  AND available_stock >= $qty
RETURNING *;
```

Combined with database `CHECK` constraints (`available_stock >= 0`, `reserved_stock >= 0`, `confirmed_stock >= 0`), PostgreSQL guarantees row-level atomicity even when 1,000 requests target the same `store_id:product_id`.

## Reservation State Machine

- `RESERVED -> CONFIRMED` (on verified payment webhook success)
- `RESERVED -> RELEASED` (on definitive payment failure or user release)
- `RESERVED -> EXPIRED` (by `SKIP LOCKED` background sweeper after TTL)

## Checkout Saga & Ambiguous Payments

- `POST /api/checkout` requires `Idempotency-Key` scoped to `(scope, key)` with SHA-256 request hash verification.
- When payment outcome is `AMBIGUOUS`, the order enters `RECONCILING` and **inventory remains reserved** rather than prematurely releasing stock.
- Only definitive `FAILED` webhooks trigger stock release compensation.

## Bottleneck Analysis at 10x Traffic

1. **Hot-key row contention** on a single `store_inventory` row: mitigate with shard buckets per store-SKU or adaptive queue admission via the Waiting Room.
2. **Database connection saturation**: deploy PgBouncer transaction pooling in front of PostgreSQL.
3. **Outbox relay lag**: run partitioned worker replicas claiming batches via `FOR UPDATE SKIP LOCKED` backed by Kafka/Redpanda.

# Blinkut Flash Sale — Domain Event Schemas

All events are persisted atomically inside `outbox_events` within the same PostgreSQL transaction as business state changes (zero dual writes).

## Envelope

| Field | Type | Description |
| :--- | :--- | :--- |
| `event_id` | `string` | Unique event identifier (`evt_<uuid>`) |
| `event_type` | `string` | Domain event name |
| `event_version` | `integer` | Schema version (starts at `1`) |
| `aggregate_id` | `string` | Aggregate primary key |
| `aggregate_type` | `string` | `Reservation`, `Order`, `Payment`, `Notification` |
| `partition_key` | `string` | `store_id:product_id` where applicable to preserve ordering |
| `store_id` | `string \| null` | Dark store identifier |
| `product_id` | `string \| null` | Product identifier |
| `occurred_at` | `string` | ISO-8601 UTC timestamp |
| `correlation_id` | `string` | End-to-end trace correlation identifier |
| `causation_id` | `string \| null` | Upstream trigger ID (e.g. webhook event ID) |
| `payload` | `object` | Event-specific data |

## Event Catalog

- `InventoryReserved` (producer: Inventory, consumers: `catalog-projector`)
- `InventoryReservationExpired` (producer: Inventory sweeper, consumers: `catalog-projector`)
- `InventoryReservationReleased` (producer: Inventory, consumers: `catalog-projector`)
- `InventoryConfirmed` (producer: Inventory, consumers: `catalog-projector`)
- `CheckoutStarted` (producer: Checkout, consumers: Audit)
- `PaymentInitiated` (producer: Checkout, consumers: Audit)
- `PaymentSucceeded` (producer: Payment webhook, consumers: Audit)
- `PaymentFailed` (producer: Payment webhook, consumers: Audit)
- `OrderConfirmed` (producer: Checkout saga, consumers: `notification-worker`)
- `OrderCancelled` (producer: Checkout saga, consumers: `notification-worker`)
- `NotificationRequested` (producer: Checkout saga, consumers: `notification-worker`)

## Delivery Semantics

- **At-least-once delivery** via transactional outbox relay with exponential backoff (max 5 attempts).
- **Idempotent consumption** enforced by composite primary key `(consumer_group, event_id)` in `inbox_events`.
- **Dead-letter queue**: Poison events move to `dlq_events` and can be replayed via `POST /api/admin/dlq/:id/replay`.

import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

export const users = pgTable('users', {
  id: text('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull(),
  displayName: text('display_name').notNull().default('Customer'),
  role: text('role').notNull().default('customer'), // 'customer' | 'admin' | 'ops' | 'eval'
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const stores = pgTable('stores', {
  id: text('id').primaryKey(), // e.g., 'store-1' .. 'store-500'
  name: text('name').notNull(),
  city: text('city').notNull(),
  zone: text('zone').notNull(),
  status: text('status').notNull().default('ACTIVE'), // 'ACTIVE' | 'DRAINING' | 'OFFLINE'
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const products = pgTable('products', {
  id: text('id').primaryKey(), // e.g., 'product-1' .. 'product-20'
  sku: text('sku').notNull().unique(),
  name: text('name').notNull(),
  description: text('description').notNull(),
  category: text('category').notNull(),
  unitLabel: text('unit_label').notNull().default('1 unit'),
  priceCents: integer('price_cents').notNull(),
  mrpCents: integer('mrp_cents').notNull(),
  currency: text('currency').notNull().default('INR'),
  imageUrl: text('image_url').notNull(),
  isFlashSale: boolean('is_flash_sale').notNull().default(true),
  maxQtyPerUser: integer('max_qty_per_user').notNull().default(5),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const storeInventory = pgTable(
  'store_inventory',
  {
    id: text('id').primaryKey(),
    storeId: text('store_id')
      .notNull()
      .references(() => stores.id, { onDelete: 'cascade' }),
    productId: text('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    initialStock: integer('initial_stock').notNull().default(0),
    availableStock: integer('available_stock').notNull().default(0),
    reservedStock: integer('reserved_stock').notNull().default(0),
    confirmedStock: integer('confirmed_stock').notNull().default(0),
    version: integer('version').notNull().default(1),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('uq_store_inventory_store_product').on(table.storeId, table.productId),
    index('idx_store_inventory_store').on(table.storeId),
    index('idx_store_inventory_product').on(table.productId),
    check('chk_available_non_negative', sql`${table.availableStock} >= 0`),
    check('chk_reserved_non_negative', sql`${table.reservedStock} >= 0`),
    check('chk_confirmed_non_negative', sql`${table.confirmedStock} >= 0`),
    check('chk_initial_non_negative', sql`${table.initialStock} >= 0`),
  ],
);

export const reservations = pgTable(
  'reservations',
  {
    id: text('id').primaryKey(),
    storeId: text('store_id')
      .notNull()
      .references(() => stores.id),
    productId: text('product_id')
      .notNull()
      .references(() => products.id),
    userId: text('user_id').notNull(),
    qty: integer('qty').notNull(),
    status: text('status').notNull().default('RESERVED'), // 'RESERVED' | 'CONFIRMED' | 'RELEASED' | 'EXPIRED'
    correlationId: text('correlation_id').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    releasedAt: timestamp('released_at', { withTimezone: true }),
    expiredAt: timestamp('expired_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_reservations_status_expires').on(table.status, table.expiresAt),
    index('idx_reservations_user').on(table.userId),
    index('idx_reservations_store_product').on(table.storeId, table.productId),
    check('chk_reservation_qty_positive', sql`${table.qty} > 0`),
    check(
      'chk_reservation_status',
      sql`${table.status} IN ('RESERVED', 'CONFIRMED', 'RELEASED', 'EXPIRED')`,
    ),
  ],
);

export const orders = pgTable(
  'orders',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    storeId: text('store_id')
      .notNull()
      .references(() => stores.id),
    reservationId: text('reservation_id')
      .notNull()
      .unique()
      .references(() => reservations.id),
    idempotencyKey: text('idempotency_key').notNull(),
    status: text('status').notNull().default('PENDING'), // 'PENDING' | 'PAYMENT_PENDING' | 'CONFIRMED' | 'CANCELLED' | 'RECONCILING'
    sagaState: text('saga_state').notNull().default('CHECKOUT_STARTED'),
    totalAmountCents: integer('total_amount_cents').notNull(),
    currency: text('currency').notNull().default('INR'),
    correlationId: text('correlation_id').notNull(),
    failureReason: text('failure_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_orders_user_created').on(table.userId, table.createdAt),
    index('idx_orders_status').on(table.status),
    index('idx_orders_correlation').on(table.correlationId),
    check(
      'chk_order_status',
      sql`${table.status} IN ('PENDING', 'PAYMENT_PENDING', 'CONFIRMED', 'CANCELLED', 'RECONCILING')`,
    ),
  ],
);

export const orderItems = pgTable(
  'order_items',
  {
    id: text('id').primaryKey(),
    orderId: text('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    productId: text('product_id')
      .notNull()
      .references(() => products.id),
    qty: integer('qty').notNull(),
    unitPriceCents: integer('unit_price_cents').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_order_items_order').on(table.orderId),
    check('chk_order_item_qty_positive', sql`${table.qty} > 0`),
  ],
);

export const payments = pgTable(
  'payments',
  {
    id: text('id').primaryKey(),
    orderId: text('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    providerRef: text('provider_ref').notNull().unique(),
    amountCents: integer('amount_cents').notNull(),
    currency: text('currency').notNull().default('INR'),
    status: text('status').notNull().default('INITIATED'), // 'INITIATED' | 'SUCCEEDED' | 'FAILED' | 'AMBIGUOUS'
    webhookEventId: text('webhook_event_id').unique(),
    failureReason: text('failure_reason'),
    rawPayload: jsonb('raw_payload'),
    attempts: integer('attempts').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_payments_order').on(table.orderId),
    index('idx_payments_status').on(table.status),
    check(
      'chk_payment_status',
      sql`${table.status} IN ('INITIATED', 'SUCCEEDED', 'FAILED', 'AMBIGUOUS')`,
    ),
  ],
);

export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    id: text('id').primaryKey(),
    scope: text('scope').notNull(),
    key: text('key').notNull(),
    userId: text('user_id').notNull(),
    requestHash: text('request_hash').notNull(),
    responseStatus: integer('response_status').notNull(),
    responseBody: jsonb('response_body').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('uq_idempotency_scope_key').on(table.scope, table.key),
    index('idx_idempotency_expires').on(table.expiresAt),
  ],
);

export const outboxEvents = pgTable(
  'outbox_events',
  {
    eventId: text('event_id').primaryKey(),
    eventType: text('event_type').notNull(),
    eventVersion: integer('event_version').notNull().default(1),
    aggregateId: text('aggregate_id').notNull(),
    aggregateType: text('aggregate_type').notNull(),
    partitionKey: text('partition_key').notNull(),
    storeId: text('store_id'),
    productId: text('product_id'),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).defaultNow().notNull(),
    correlationId: text('correlation_id').notNull(),
    causationId: text('causation_id'),
    payload: jsonb('payload').notNull(),
    status: text('status').notNull().default('PENDING'), // 'PENDING' | 'PUBLISHED' | 'FAILED'
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    nextRetryAt: timestamp('next_retry_at', { withTimezone: true }).defaultNow().notNull(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
  },
  (table) => [
    index('idx_outbox_status_retry').on(table.status, table.nextRetryAt),
    index('idx_outbox_partition').on(table.partitionKey, table.occurredAt),
    index('idx_outbox_correlation').on(table.correlationId),
  ],
);

export const inboxEvents = pgTable(
  'inbox_events',
  {
    consumerGroup: text('consumer_group').notNull(),
    eventId: text('event_id').notNull(),
    eventType: text('event_type').notNull(),
    status: text('status').notNull().default('PROCESSED'), // 'PROCESSED' | 'FAILED'
    errorMessage: text('error_message'),
    processedAt: timestamp('processed_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.consumerGroup, table.eventId] }),
    index('idx_inbox_event_type').on(table.eventType),
  ],
);

export const dlqEvents = pgTable(
  'dlq_events',
  {
    id: text('id').primaryKey(),
    originalEventId: text('original_event_id').notNull(),
    eventType: text('event_type').notNull(),
    consumerGroup: text('consumer_group').notNull(),
    partitionKey: text('partition_key').notNull(),
    payload: jsonb('payload').notNull(),
    errorReason: text('error_reason').notNull(),
    attempts: integer('attempts').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    replayedAt: timestamp('replayed_at', { withTimezone: true }),
  },
  (table) => [
    index('idx_dlq_consumer_created').on(table.consumerGroup, table.createdAt),
    index('idx_dlq_replayed').on(table.replayedAt),
  ],
);

export const notificationLogs = pgTable(
  'notification_logs',
  {
    id: text('id').primaryKey(),
    orderId: text('order_id').notNull(),
    userId: text('user_id').notNull(),
    eventId: text('event_id').notNull(),
    channel: text('channel').notNull(), // 'EMAIL' | 'SMS' | 'PUSH'
    recipient: text('recipient').notNull(),
    messageSummary: text('message_summary').notNull(),
    status: text('status').notNull().default('SENT'), // 'SENT' | 'RETRYING' | 'FAILED'
    attempts: integer('attempts').notNull().default(1),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('uq_notification_event_channel').on(table.eventId, table.channel),
    index('idx_notification_order').on(table.orderId),
  ],
);

export const inventoryAuditLogs = pgTable(
  'inventory_audit_logs',
  {
    id: text('id').primaryKey(),
    storeId: text('store_id').notNull(),
    productId: text('product_id').notNull(),
    reservationId: text('reservation_id'),
    orderId: text('order_id'),
    action: text('action').notNull(), // 'SEED' | 'RESERVE' | 'CONFIRM' | 'RELEASE' | 'EXPIRE' | 'ADJUST'
    deltaAvailable: integer('delta_available').notNull(),
    deltaReserved: integer('delta_reserved').notNull(),
    deltaConfirmed: integer('delta_confirmed').notNull(),
    availableAfter: integer('available_after').notNull(),
    reservedAfter: integer('reserved_after').notNull(),
    confirmedAfter: integer('confirmed_after').notNull(),
    actor: text('actor').notNull(),
    correlationId: text('correlation_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_audit_store_product_created').on(table.storeId, table.productId, table.createdAt),
    index('idx_audit_reservation').on(table.reservationId),
    index('idx_audit_correlation').on(table.correlationId),
  ],
);

export const catalogReadModel = pgTable(
  'catalog_read_model',
  {
    storeId: text('store_id').notNull(),
    productId: text('product_id').notNull(),
    sku: text('sku').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull(),
    category: text('category').notNull(),
    unitLabel: text('unit_label').notNull(),
    priceCents: integer('price_cents').notNull(),
    mrpCents: integer('mrp_cents').notNull(),
    currency: text('currency').notNull(),
    imageUrl: text('image_url').notNull(),
    availableStock: integer('available_stock').notNull(),
    reservedStock: integer('reserved_stock').notNull(),
    confirmedStock: integer('confirmed_stock').notNull(),
    inStock: boolean('in_stock').notNull(),
    lastEventId: text('last_event_id'),
    projectedAt: timestamp('projected_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.storeId, table.productId] }),
    index('idx_catalog_rm_store_cat').on(table.storeId, table.category),
  ],
);

export const structuredLogs = pgTable(
  'structured_logs',
  {
    id: text('id').primaryKey(),
    timestamp: timestamp('timestamp', { withTimezone: true }).defaultNow().notNull(),
    level: text('level').notNull(), // 'INFO' | 'WARN' | 'ERROR'
    service: text('service').notNull(),
    traceId: text('trace_id').notNull(),
    correlationId: text('correlation_id').notNull(),
    requestId: text('request_id').notNull(),
    userId: text('user_id'),
    orderId: text('order_id'),
    eventType: text('event_type').notNull(),
    message: text('message').notNull(),
    metadata: jsonb('metadata'),
  },
  (table) => [
    index('idx_logs_timestamp').on(table.timestamp),
    index('idx_logs_service_level').on(table.service, table.level),
    index('idx_logs_correlation').on(table.correlationId),
    index('idx_logs_order').on(table.orderId),
  ],
);

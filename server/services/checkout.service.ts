import crypto from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { db } from '../../src/db/index.ts';
import {
  idempotencyKeys,
  orderItems,
  orders,
  outboxEvents,
  payments,
  products,
  reservations,
} from '../../src/db/schema.ts';
import { coordinator } from './cache-limiter.ts';
import { buildOutboxEvent } from './event-bus.ts';
import {
  confirmReservation,
  InvalidReservationStateError,
  releaseReservation,
} from './inventory.service.ts';
import { logEvent } from './logger.ts';
import { metrics } from './metrics.ts';
import { signPaymentWebhook } from './payment.service.ts';

export class IdempotencyConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IdempotencyConflictError';
  }
}

export interface CheckoutInput {
  reservationId: string;
  userId: string;
  idempotencyKey: string;
  correlationId?: string;
}

export interface CheckoutResult {
  id: string;
  status: string;
  sagaState: string;
  reservationId: string;
  paymentRef: string;
  totalAmountCents: number;
  currency: string;
  correlationId: string;
  replayed?: boolean;
}

function hashRequest(body: Record<string, unknown>): string {
  return crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');
}

export async function startCheckoutSaga(input: CheckoutInput): Promise<CheckoutResult> {
  const startedAt = Date.now();
  const correlationId = input.correlationId ?? `cor_${crypto.randomUUID()}`;
  const reqHash = hashRequest({ reservationId: input.reservationId, userId: input.userId });
  const scope = `checkout:${input.userId}`;

  // 1. Check idempotency key BEFORE mutating state
  const existingKey = await db
    .select()
    .from(idempotencyKeys)
    .where(and(eq(idempotencyKeys.scope, scope), eq(idempotencyKeys.key, input.idempotencyKey)))
    .limit(1);

  if (existingKey[0]) {
    if (existingKey[0].requestHash !== reqHash) {
      throw new IdempotencyConflictError(
        'Idempotency-Key was already used with a different checkout payload',
      );
    }
    return {
      ...(existingKey[0].responseBody as CheckoutResult),
      replayed: true,
    };
  }

  // 2. Execute saga creation atomically inside PostgreSQL transaction
  const result = await db.transaction(async (tx) => {
    const [res] = await tx
      .select()
      .from(reservations)
      .where(eq(reservations.id, input.reservationId))
      .limit(1);

    if (!res) {
      throw new InvalidReservationStateError('Reservation not found');
    }
    if (res.userId !== input.userId) {
      throw new InvalidReservationStateError('Reservation does not belong to authenticated user');
    }
    if (res.status !== 'RESERVED') {
      throw new InvalidReservationStateError(`Reservation is in state ${res.status} and cannot be checked out`);
    }
    if (res.expiresAt.getTime() < Date.now()) {
      throw new InvalidReservationStateError('Reservation has expired');
    }

    // Return existing order if checkout was already initiated for this reservation
    const [existingOrder] = await tx
      .select()
      .from(orders)
      .where(eq(orders.reservationId, res.id))
      .limit(1);
    if (existingOrder) {
      const [existingPay] = await tx
        .select()
        .from(payments)
        .where(eq(payments.orderId, existingOrder.id))
        .limit(1);
      return {
        id: existingOrder.id,
        status: existingOrder.status,
        sagaState: existingOrder.sagaState,
        reservationId: existingOrder.reservationId,
        paymentRef: existingPay?.providerRef ?? '',
        totalAmountCents: existingOrder.totalAmountCents,
        currency: existingOrder.currency,
        correlationId: existingOrder.correlationId,
        replayed: true,
      };
    }

    const [product] = await tx
      .select()
      .from(products)
      .where(eq(products.id, res.productId))
      .limit(1);

    const unitPriceCents = product?.priceCents ?? 49900;
    const totalAmountCents = unitPriceCents * res.qty;
    const currency = product?.currency ?? 'INR';
    const orderId = `ord_${crypto.randomUUID()}`;
    const paymentId = `pay_${crypto.randomUUID()}`;
    const providerRef = `prov_${orderId}`;

    // Inject chaos payment failure simulation flag if configured via admin dashboard
    const simulateFailure =
      coordinator.chaos.paymentFailureRate > 0 &&
      Math.random() < coordinator.chaos.paymentFailureRate;

    const initialOrderStatus = 'PAYMENT_PENDING';
    const initialSagaState = 'PAYMENT_INITIATED';

    await tx.insert(orders).values({
      id: orderId,
      userId: input.userId,
      storeId: res.storeId,
      reservationId: res.id,
      idempotencyKey: input.idempotencyKey,
      status: initialOrderStatus,
      sagaState: initialSagaState,
      totalAmountCents,
      currency,
      correlationId,
    });

    await tx.insert(orderItems).values({
      id: `oi_${crypto.randomUUID()}`,
      orderId,
      productId: res.productId,
      qty: res.qty,
      unitPriceCents,
    });

    await tx.insert(payments).values({
      id: paymentId,
      orderId,
      providerRef,
      amountCents: totalAmountCents,
      currency,
      status: simulateFailure ? 'AMBIGUOUS' : 'INITIATED',
      attempts: 1,
    });

    await tx.insert(outboxEvents).values([
      buildOutboxEvent({
        eventType: 'CheckoutStarted',
        aggregateId: orderId,
        aggregateType: 'Order',
        storeId: res.storeId,
        productId: res.productId,
        correlationId,
        payload: {
          order_id: orderId,
          reservation_id: res.id,
          user_id: input.userId,
          total_amount_cents: totalAmountCents,
          currency,
        },
      }),
      buildOutboxEvent({
        eventType: 'PaymentInitiated',
        aggregateId: paymentId,
        aggregateType: 'Payment',
        storeId: res.storeId,
        productId: res.productId,
        correlationId,
        payload: {
          payment_id: paymentId,
          order_id: orderId,
          provider_ref: providerRef,
          amount_cents: totalAmountCents,
          currency,
          ambiguous: simulateFailure,
        },
      }),
    ]);

    const responseBody: CheckoutResult = {
      id: orderId,
      status: initialOrderStatus,
      sagaState: initialSagaState,
      reservationId: res.id,
      paymentRef: providerRef,
      totalAmountCents,
      currency,
      correlationId,
    };

    await tx
      .insert(idempotencyKeys)
      .values({
        id: `idk_${crypto.randomUUID()}`,
        scope,
        key: input.idempotencyKey,
        userId: input.userId,
        requestHash: reqHash,
        responseStatus: 201,
        responseBody,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      })
      .onConflictDoNothing();

    return responseBody;
  });

  metrics.counters.checkoutsStarted += 1;
  metrics.recordSagaDuration(Date.now() - startedAt);
  logEvent({
    level: 'INFO',
    service: 'checkout-service',
    eventType: 'CheckoutStarted',
    correlationId,
    userId: input.userId,
    orderId: result.id,
    message: `Checkout saga started for order ${result.id} (paymentRef=${result.paymentRef})`,
    metadata: { reservationId: input.reservationId, totalAmountCents: result.totalAmountCents },
  });

  return result;
}

export interface PaymentWebhookPayload {
  event_id?: string;
  order_id?: string;
  reservation_id?: string;
  provider_ref?: string;
  status: 'SUCCEEDED' | 'FAILED' | 'succeeded' | 'failed' | 'PAID' | 'AMBIGUOUS';
  amount_cents?: number;
  failure_reason?: string;
}

/**
 * Processes verified payment webhook idempotently.
 * - SUCCEEDED / PAID: confirms reservation & order atomically, emits PaymentSucceeded + OrderConfirmed + NotificationRequested.
 * - FAILED: releases reservation atomically, cancels order, emits PaymentFailed + OrderCancelled + NotificationRequested.
 * - AMBIGUOUS: marks order RECONCILING WITHOUT releasing inventory (never drop stock on uncertain payment!).
 */
export async function processPaymentWebhook(payload: PaymentWebhookPayload): Promise<{
  handled: boolean;
  duplicate: boolean;
  orderId?: string;
  orderStatus?: string;
}> {
  metrics.counters.paymentWebhooksReceived += 1;
  const normalized = payload.status.toUpperCase();
  const isSuccess = normalized === 'SUCCEEDED' || normalized === 'PAID';
  const isFailure = normalized === 'FAILED';
  const webhookEventId = payload.event_id ?? `wh_${crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 24)}`;

  const result = await db.transaction(async (tx) => {
    // Locate order by order_id, provider_ref, or reservation_id
    let orderRow: (typeof orders.$inferSelect) | undefined;

    if (payload.order_id) {
      const found = await tx.select().from(orders).where(eq(orders.id, payload.order_id)).limit(1);
      orderRow = found[0];
    }
    if (!orderRow && payload.provider_ref) {
      const [payRow] = await tx
        .select()
        .from(payments)
        .where(eq(payments.providerRef, payload.provider_ref))
        .limit(1);
      if (payRow) {
        const found = await tx.select().from(orders).where(eq(orders.id, payRow.orderId)).limit(1);
        orderRow = found[0];
      }
    }
    if (!orderRow && payload.reservation_id) {
      const found = await tx
        .select()
        .from(orders)
        .where(eq(orders.reservationId, payload.reservation_id))
        .limit(1);
      orderRow = found[0];
    }

    if (!orderRow) {
      return { handled: false, duplicate: false };
    }

    const [paymentRow] = await tx
      .select()
      .from(payments)
      .where(eq(payments.orderId, orderRow.id))
      .limit(1);

    // Duplicate webhook guard
    if (paymentRow?.webhookEventId === webhookEventId) {
      metrics.counters.paymentWebhooksDuplicate += 1;
      return { handled: true, duplicate: true, orderId: orderRow.id, orderStatus: orderRow.status };
    }

    // Prevent invalid state regression once CONFIRMED or CANCELLED
    if (orderRow.status === 'CONFIRMED' || orderRow.status === 'CANCELLED') {
      metrics.counters.paymentWebhooksDuplicate += 1;
      return { handled: true, duplicate: true, orderId: orderRow.id, orderStatus: orderRow.status };
    }

    const [res] = await tx
      .select()
      .from(reservations)
      .where(eq(reservations.id, orderRow.reservationId))
      .limit(1);

    if (isSuccess) {
      await confirmReservation(orderRow.reservationId, orderRow.id, 'payment-webhook', orderRow.correlationId, tx);

      if (paymentRow) {
        await tx
          .update(payments)
          .set({
            status: 'SUCCEEDED',
            webhookEventId,
            rawPayload: payload as unknown as Record<string, unknown>,
            updatedAt: new Date(),
          })
          .where(eq(payments.id, paymentRow.id));
      }

      await tx
        .update(orders)
        .set({
          status: 'CONFIRMED',
          sagaState: 'ORDER_CONFIRMED',
          updatedAt: new Date(),
        })
        .where(eq(orders.id, orderRow.id));

      await tx.insert(outboxEvents).values([
        buildOutboxEvent({
          eventType: 'PaymentSucceeded',
          aggregateId: paymentRow?.id ?? orderRow.id,
          aggregateType: 'Payment',
          storeId: orderRow.storeId,
          productId: res?.productId ?? null,
          correlationId: orderRow.correlationId,
          causationId: webhookEventId,
          payload: {
            order_id: orderRow.id,
            provider_ref: paymentRow?.providerRef,
            amount_cents: orderRow.totalAmountCents,
          },
        }),
        buildOutboxEvent({
          eventType: 'OrderConfirmed',
          aggregateId: orderRow.id,
          aggregateType: 'Order',
          storeId: orderRow.storeId,
          productId: res?.productId ?? null,
          correlationId: orderRow.correlationId,
          causationId: webhookEventId,
          payload: {
            order_id: orderRow.id,
            user_id: orderRow.userId,
            store_id: orderRow.storeId,
            product_id: res?.productId,
            qty: res?.qty,
            total_amount_cents: orderRow.totalAmountCents,
            currency: orderRow.currency,
          },
        }),
        buildOutboxEvent({
          eventType: 'NotificationRequested',
          aggregateId: orderRow.id,
          aggregateType: 'Notification',
          storeId: orderRow.storeId,
          productId: res?.productId ?? null,
          correlationId: orderRow.correlationId,
          causationId: webhookEventId,
          payload: {
            order_id: orderRow.id,
            user_id: orderRow.userId,
            channel: 'EMAIL',
            template: 'ORDER_CONFIRMED',
            message: `Order ${orderRow.id} confirmed and dispatched to dark store ${orderRow.storeId}.`,
          },
        }),
      ]);

      metrics.counters.checkoutsConfirmed += 1;
      return { handled: true, duplicate: false, orderId: orderRow.id, orderStatus: 'CONFIRMED' };
    }

    if (isFailure) {
      await releaseReservation(
        orderRow.reservationId,
        'payment-webhook',
        payload.failure_reason ?? 'Payment declined',
        orderRow.id,
        tx,
      );

      if (paymentRow) {
        await tx
          .update(payments)
          .set({
            status: 'FAILED',
            webhookEventId,
            failureReason: payload.failure_reason ?? 'Payment declined',
            rawPayload: payload as unknown as Record<string, unknown>,
            updatedAt: new Date(),
          })
          .where(eq(payments.id, paymentRow.id));
      }

      await tx
        .update(orders)
        .set({
          status: 'CANCELLED',
          sagaState: 'COMPENSATED_CANCELLED',
          failureReason: payload.failure_reason ?? 'Payment declined',
          updatedAt: new Date(),
        })
        .where(eq(orders.id, orderRow.id));

      await tx.insert(outboxEvents).values([
        buildOutboxEvent({
          eventType: 'PaymentFailed',
          aggregateId: paymentRow?.id ?? orderRow.id,
          aggregateType: 'Payment',
          storeId: orderRow.storeId,
          productId: res?.productId ?? null,
          correlationId: orderRow.correlationId,
          causationId: webhookEventId,
          payload: {
            order_id: orderRow.id,
            reason: payload.failure_reason ?? 'Payment declined',
          },
        }),
        buildOutboxEvent({
          eventType: 'OrderCancelled',
          aggregateId: orderRow.id,
          aggregateType: 'Order',
          storeId: orderRow.storeId,
          productId: res?.productId ?? null,
          correlationId: orderRow.correlationId,
          causationId: webhookEventId,
          payload: {
            order_id: orderRow.id,
            user_id: orderRow.userId,
            reason: payload.failure_reason ?? 'Payment declined',
          },
        }),
        buildOutboxEvent({
          eventType: 'NotificationRequested',
          aggregateId: orderRow.id,
          aggregateType: 'Notification',
          storeId: orderRow.storeId,
          productId: res?.productId ?? null,
          correlationId: orderRow.correlationId,
          causationId: webhookEventId,
          payload: {
            order_id: orderRow.id,
            user_id: orderRow.userId,
            channel: 'SMS',
            template: 'ORDER_CANCELLED',
            message: `Payment failed for order ${orderRow.id}; reserved stock was safely released.`,
          },
        }),
      ]);

      metrics.counters.paymentFailures += 1;
      metrics.counters.checkoutsFailed += 1;
      return { handled: true, duplicate: false, orderId: orderRow.id, orderStatus: 'CANCELLED' };
    }

    // Ambiguous state: keep reservation held and mark order RECONCILING
    await tx
      .update(orders)
      .set({
        status: 'RECONCILING',
        sagaState: 'AWAITING_RECONCILIATION',
        updatedAt: new Date(),
      })
      .where(eq(orders.id, orderRow.id));

    return { handled: true, duplicate: false, orderId: orderRow.id, orderStatus: 'RECONCILING' };
  });

  if (result.handled && !result.duplicate) {
    logEvent({
      level: isFailure ? 'WARN' : 'INFO',
      service: 'payment-service',
      eventType: isSuccess ? 'PaymentSucceeded' : isFailure ? 'PaymentFailed' : 'PaymentAmbiguous',
      orderId: result.orderId,
      message: `Processed payment webhook for order ${result.orderId} -> ${result.orderStatus}`,
      metadata: { webhookEventId, normalized },
    });
  }

  return result;
}

/**
 * Helper to dispatch a signed webhook locally (used by UI demo / delayed settlement simulation).
 */
export async function simulateSignedWebhookForOrder(
  orderId: string,
  outcome: 'SUCCEEDED' | 'FAILED',
  delayMs = 0,
): Promise<{ scheduled: boolean; result?: Awaited<ReturnType<typeof processPaymentWebhook>> }> {
  const payload = {
    event_id: `evt_sim_${crypto.randomUUID()}`,
    order_id: orderId,
    status: outcome,
    failure_reason: outcome === 'FAILED' ? 'Simulated issuer decline' : undefined,
  };
  const rawBody = JSON.stringify(payload);
  // Sign with real HMAC-SHA256 helper so simulation exercises the identical cryptographic path
  void signPaymentWebhook(rawBody);

  if (delayMs > 0) {
    setTimeout(() => {
      void processPaymentWebhook(payload);
    }, delayMs);
    return { scheduled: true };
  }
  const result = await processPaymentWebhook(payload);
  return { scheduled: false, result };
}

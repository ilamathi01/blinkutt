import crypto from 'node:crypto';
import { db } from '../../src/db/index.ts';
import { notificationLogs } from '../../src/db/schema.ts';
import type { EventEnvelope } from './event-bus.ts';
import { logEvent } from './logger.ts';
import { metrics } from './metrics.ts';

/**
 * Idempotent notification worker consumer.
 * Persists delivery records with unique (event_id, channel) constraint.
 */
export async function handleNotificationEvent(event: EventEnvelope): Promise<void> {
  const payload = event.payload as {
    order_id?: string;
    user_id?: string;
    channel?: string;
    message?: string;
    template?: string;
  };

  const orderId = payload.order_id ?? event.aggregate_id;
  const userId = payload.user_id ?? 'unknown';
  const channel = payload.channel ?? 'EMAIL';
  const summary =
    payload.message ??
    (event.event_type === 'OrderConfirmed'
      ? `Order ${orderId} confirmed and being packed.`
      : event.event_type === 'OrderCancelled'
        ? `Order ${orderId} cancelled; reserved inventory released.`
        : `Update for order ${orderId}: ${event.event_type}`);

  const inserted = await db
    .insert(notificationLogs)
    .values({
      id: `ntf_${crypto.randomUUID()}`,
      orderId,
      userId,
      eventId: event.event_id,
      channel,
      recipient: userId.includes('@') ? userId : `${userId}@blinkut.local`,
      messageSummary: summary,
      status: 'SENT',
      attempts: 1,
    })
    .onConflictDoNothing()
    .returning({ id: notificationLogs.id });

  if (inserted.length > 0) {
    metrics.counters.notificationsSent += 1;
    logEvent({
      level: 'INFO',
      service: 'notification-worker',
      eventType: 'NotificationSent',
      correlationId: event.correlation_id,
      userId,
      orderId,
      message: `Sent ${channel} notification for ${orderId}`,
      metadata: { template: payload.template ?? event.event_type },
    });
  }
}

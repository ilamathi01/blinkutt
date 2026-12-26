import dotenv from 'dotenv';
dotenv.config();

import { pool } from '../src/db/index.ts';
import { registerConsumer, relayOutboxBatch } from '../server/services/event-bus.ts';
import { projectInventoryEvent } from '../server/services/catalog.service.ts';
import { handleNotificationEvent } from '../server/services/notification.service.ts';

registerConsumer(
  'catalog-projector',
  [
    'InventoryReserved',
    'InventoryReservationExpired',
    'InventoryReservationReleased',
    'InventoryConfirmed',
  ],
  projectInventoryEvent,
);

registerConsumer(
  'notification-worker',
  ['OrderConfirmed', 'OrderCancelled', 'NotificationRequested'],
  handleNotificationEvent,
);

const POLL_MS = Math.max(100, Number(process.env.WORKER_POLL_MS || 250));
let stopping = false;

async function loop() {
  while (!stopping) {
    try {
      const res = await relayOutboxBatch(2);
      if (res.published > 0 || res.failed > 0) {
        console.log(
          JSON.stringify({
            service: 'outbox-worker',
            event: 'BatchProcessed',
            pid: process.pid,
            published: res.published,
            failed: res.failed,
          }),
        );
      }
    } catch (err) {
      console.error(
        JSON.stringify({
          service: 'outbox-worker',
          event: 'PollError',
          pid: process.pid,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

const shutdown = () => {
  stopping = true;
  void pool.end().finally(() => process.exit(0));
};

process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

console.log(JSON.stringify({ service: 'outbox-worker', event: 'WorkerStarted', pid: process.pid }));
void loop();

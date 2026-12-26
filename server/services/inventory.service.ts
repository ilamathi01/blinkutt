import crypto from 'node:crypto';
import { and, eq, gte, lt, sql } from 'drizzle-orm';
import { db } from '../../src/db/index.ts';
import {
  inventoryAuditLogs,
  outboxEvents,
  products,
  reservations,
  storeInventory,
} from '../../src/db/schema.ts';
import { coordinator } from './cache-limiter.ts';
import { buildOutboxEvent } from './event-bus.ts';
import { logEvent } from './logger.ts';
import { metrics } from './metrics.ts';

export class InsufficientStockError extends Error {
  constructor(message = 'Insufficient stock available for this product at the selected store') {
    super(message);
    this.name = 'InsufficientStockError';
  }
}

export class InvalidReservationStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidReservationStateError';
  }
}

export interface ReserveInput {
  storeId: string;
  productId: string;
  qty: number;
  userId: string;
  correlationId?: string;
  ttlSeconds?: number;
}

export interface ReserveResult {
  reservationId: string;
  storeId: string;
  productId: string;
  qty: number;
  status: string;
  expiresAt: string;
  availableAfter: number;
}

/**
 * Atomic zero-oversell inventory reservation inside a single PostgreSQL transaction.
 * Uses conditional UPDATE (`available_stock >= qty`) backed by CHECK constraint (`available_stock >= 0`).
 * Never relies on Redis locks for correctness.
 */
export async function reserveInventory(input: ReserveInput): Promise<ReserveResult> {
  const correlationId = input.correlationId ?? `cor_${crypto.randomUUID()}`;
  const ttlSeconds = input.ttlSeconds ?? Number(process.env.RESERVATION_TTL_SECONDS || 300);

  if (!Number.isInteger(input.qty) || input.qty <= 0 || input.qty > 100) {
    throw new InvalidReservationStateError('Quantity must be a positive integer between 1 and 100');
  }

  try {
    const result = await db.transaction(async (tx) => {
      // Atomic conditional stock decrement — PostgreSQL locks the row for this statement
      // and prevents any concurrent transaction from driving available_stock below 0.
      const updated = await tx
        .update(storeInventory)
        .set({
          availableStock: sql`${storeInventory.availableStock} - ${input.qty}`,
          reservedStock: sql`${storeInventory.reservedStock} + ${input.qty}`,
          version: sql`${storeInventory.version} + 1`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(storeInventory.storeId, input.storeId),
            eq(storeInventory.productId, input.productId),
            gte(storeInventory.availableStock, input.qty),
          ),
        )
        .returning();

      if (updated.length === 0) {
        throw new InsufficientStockError();
      }

      const inv = updated[0];
      const reservationId = `res_${crypto.randomUUID()}`;
      const expiresAt = new Date(Date.now() + ttlSeconds * 1000);

      await tx.insert(reservations).values({
        id: reservationId,
        storeId: input.storeId,
        productId: input.productId,
        userId: input.userId,
        qty: input.qty,
        status: 'RESERVED',
        correlationId,
        expiresAt,
      });

      await tx.insert(inventoryAuditLogs).values({
        id: `aud_${crypto.randomUUID()}`,
        storeId: input.storeId,
        productId: input.productId,
        reservationId,
        action: 'RESERVE',
        deltaAvailable: -input.qty,
        deltaReserved: input.qty,
        deltaConfirmed: 0,
        availableAfter: inv.availableStock,
        reservedAfter: inv.reservedStock,
        confirmedAfter: inv.confirmedStock,
        actor: input.userId,
        correlationId,
      });

      await tx.insert(outboxEvents).values(
        buildOutboxEvent({
          eventType: 'InventoryReserved',
          aggregateId: reservationId,
          aggregateType: 'Reservation',
          storeId: input.storeId,
          productId: input.productId,
          correlationId,
          payload: {
            reservation_id: reservationId,
            store_id: input.storeId,
            product_id: input.productId,
            user_id: input.userId,
            qty: input.qty,
            available_after: inv.availableStock,
            reserved_after: inv.reservedStock,
            confirmed_after: inv.confirmedStock,
            expires_at: expiresAt.toISOString(),
          },
        }),
      );

      return {
        reservationId,
        storeId: input.storeId,
        productId: input.productId,
        qty: input.qty,
        status: 'RESERVED',
        expiresAt: expiresAt.toISOString(),
        availableAfter: inv.availableStock,
      };
    });

    coordinator.invalidateStoreCache(input.storeId);
    metrics.counters.reservationsTotal += 1;
    logEvent({
      level: 'INFO',
      service: 'inventory-service',
      eventType: 'InventoryReserved',
      correlationId,
      userId: input.userId,
      message: `Reserved ${input.qty} unit(s) of ${input.productId} at ${input.storeId}`,
      metadata: {
        reservationId: result.reservationId,
        availableAfter: result.availableAfter,
      },
    });
    return result;
  } catch (err) {
    if (err instanceof InsufficientStockError) {
      metrics.counters.reservationsRejectedStock += 1;
      logEvent({
        level: 'WARN',
        service: 'inventory-service',
        eventType: 'ReservationRejectedOutOfStock',
        correlationId,
        userId: input.userId,
        message: `Rejected reservation of ${input.qty} unit(s) for ${input.productId} at ${input.storeId}: stock unavailable`,
      });
      throw err;
    }
    throw err;
  }
}

/**
 * Atomic confirmation: RESERVED -> CONFIRMED
 * Idempotent if already CONFIRMED. Never double-confirms stock.
 */
export async function confirmReservation(
  reservationId: string,
  orderId: string,
  actor: string,
  correlationId?: string,
  existingTx?: Parameters<Parameters<typeof db.transaction>[0]>[0],
): Promise<{ alreadyConfirmed: boolean; reservation: typeof reservations.$inferSelect }> {
  const run = async (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => {
    const [existing] = await tx
      .select()
      .from(reservations)
      .where(eq(reservations.id, reservationId))
      .limit(1);

    if (!existing) {
      throw new InvalidReservationStateError(`Reservation ${reservationId} not found`);
    }
    if (existing.status === 'CONFIRMED') {
      return { alreadyConfirmed: true, reservation: existing };
    }

    const updatedRes = await tx
      .update(reservations)
      .set({
        status: 'CONFIRMED',
        confirmedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(and(eq(reservations.id, reservationId), eq(reservations.status, 'RESERVED')))
      .returning();

    if (updatedRes.length === 0) {
      const [latest] = await tx
        .select()
        .from(reservations)
        .where(eq(reservations.id, reservationId))
        .limit(1);
      if (latest?.status === 'CONFIRMED') {
        return { alreadyConfirmed: true, reservation: latest };
      }
      throw new InvalidReservationStateError(
        `Cannot confirm reservation ${reservationId} in state ${latest?.status ?? 'UNKNOWN'}`,
      );
    }

    const res = updatedRes[0];
    const [inv] = await tx
      .update(storeInventory)
      .set({
        reservedStock: sql`${storeInventory.reservedStock} - ${res.qty}`,
        confirmedStock: sql`${storeInventory.confirmedStock} + ${res.qty}`,
        version: sql`${storeInventory.version} + 1`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(storeInventory.storeId, res.storeId),
          eq(storeInventory.productId, res.productId),
          gte(storeInventory.reservedStock, res.qty),
        ),
      )
      .returning();

    if (!inv) {
      throw new InvalidReservationStateError('Invariant violation: reserved stock insufficient during confirm');
    }

    const corr = correlationId ?? res.correlationId;
    await tx.insert(inventoryAuditLogs).values({
      id: `aud_${crypto.randomUUID()}`,
      storeId: res.storeId,
      productId: res.productId,
      reservationId: res.id,
      orderId,
      action: 'CONFIRM',
      deltaAvailable: 0,
      deltaReserved: -res.qty,
      deltaConfirmed: res.qty,
      availableAfter: inv.availableStock,
      reservedAfter: inv.reservedStock,
      confirmedAfter: inv.confirmedStock,
      actor,
      correlationId: corr,
    });

    await tx.insert(outboxEvents).values(
      buildOutboxEvent({
        eventType: 'InventoryConfirmed',
        aggregateId: res.id,
        aggregateType: 'Reservation',
        storeId: res.storeId,
        productId: res.productId,
        correlationId: corr,
        payload: {
          reservation_id: res.id,
          order_id: orderId,
          store_id: res.storeId,
          product_id: res.productId,
          qty: res.qty,
          available_after: inv.availableStock,
          reserved_after: inv.reservedStock,
          confirmed_after: inv.confirmedStock,
        },
      }),
    );

    return { alreadyConfirmed: false, reservation: res };
  };

  const out = existingTx ? await run(existingTx) : await db.transaction(run);
  if (!out.alreadyConfirmed) {
    coordinator.invalidateStoreCache(out.reservation.storeId);
    metrics.counters.reservationsConfirmed += 1;
  }
  return out;
}

/**
 * Atomic release: RESERVED -> RELEASED
 * Restores available stock safely and idempotently.
 */
export async function releaseReservation(
  reservationId: string,
  actor: string,
  reason: string,
  orderId?: string | null,
  existingTx?: Parameters<Parameters<typeof db.transaction>[0]>[0],
): Promise<{ released: boolean; status: string }> {
  const run = async (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => {
    const updatedRes = await tx
      .update(reservations)
      .set({
        status: 'RELEASED',
        releasedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(and(eq(reservations.id, reservationId), eq(reservations.status, 'RESERVED')))
      .returning();

    if (updatedRes.length === 0) {
      const [latest] = await tx
        .select()
        .from(reservations)
        .where(eq(reservations.id, reservationId))
        .limit(1);
      if (!latest) throw new InvalidReservationStateError(`Reservation ${reservationId} not found`);
      return { released: false, status: latest.status, storeId: latest.storeId };
    }

    const res = updatedRes[0];
    const [inv] = await tx
      .update(storeInventory)
      .set({
        availableStock: sql`${storeInventory.availableStock} + ${res.qty}`,
        reservedStock: sql`${storeInventory.reservedStock} - ${res.qty}`,
        version: sql`${storeInventory.version} + 1`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(storeInventory.storeId, res.storeId),
          eq(storeInventory.productId, res.productId),
          gte(storeInventory.reservedStock, res.qty),
        ),
      )
      .returning();

    if (!inv) {
      throw new InvalidReservationStateError('Invariant violation: reserved stock insufficient during release');
    }

    await tx.insert(inventoryAuditLogs).values({
      id: `aud_${crypto.randomUUID()}`,
      storeId: res.storeId,
      productId: res.productId,
      reservationId: res.id,
      orderId: orderId ?? null,
      action: 'RELEASE',
      deltaAvailable: res.qty,
      deltaReserved: -res.qty,
      deltaConfirmed: 0,
      availableAfter: inv.availableStock,
      reservedAfter: inv.reservedStock,
      confirmedAfter: inv.confirmedStock,
      actor,
      correlationId: res.correlationId,
    });

    await tx.insert(outboxEvents).values(
      buildOutboxEvent({
        eventType: 'InventoryReservationReleased',
        aggregateId: res.id,
        aggregateType: 'Reservation',
        storeId: res.storeId,
        productId: res.productId,
        correlationId: res.correlationId,
        payload: {
          reservation_id: res.id,
          store_id: res.storeId,
          product_id: res.productId,
          qty: res.qty,
          reason,
          available_after: inv.availableStock,
          reserved_after: inv.reservedStock,
          confirmed_after: inv.confirmedStock,
        },
      }),
    );

    return { released: true, status: 'RELEASED', storeId: res.storeId };
  };

  const out = existingTx ? await run(existingTx) : await db.transaction(run);
  if (out.released) {
    coordinator.invalidateStoreCache(out.storeId);
    metrics.counters.reservationsReleased += 1;
  }
  return { released: out.released, status: out.status };
}

/**
 * Background sweeper: expires stale RESERVED rows safely using FOR UPDATE SKIP LOCKED.
 * Multiple worker replicas can execute this simultaneously without double-restoring stock.
 */
export async function expireReservations(batchSize = 50): Promise<number> {
  const expiredCount = await db.transaction(async (tx) => {
    const staleRows = await tx
      .select({ id: reservations.id })
      .from(reservations)
      .where(and(eq(reservations.status, 'RESERVED'), lt(reservations.expiresAt, new Date())))
      .limit(batchSize)
      .for('update', { skipLocked: true });

    let count = 0;
    for (const row of staleRows) {
      const updated = await tx
        .update(reservations)
        .set({
          status: 'EXPIRED',
          expiredAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(eq(reservations.id, row.id), eq(reservations.status, 'RESERVED')))
        .returning();

      if (updated.length === 0) continue;
      const res = updated[0];

      const [inv] = await tx
        .update(storeInventory)
        .set({
          availableStock: sql`${storeInventory.availableStock} + ${res.qty}`,
          reservedStock: sql`${storeInventory.reservedStock} - ${res.qty}`,
          version: sql`${storeInventory.version} + 1`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(storeInventory.storeId, res.storeId),
            eq(storeInventory.productId, res.productId),
            gte(storeInventory.reservedStock, res.qty),
          ),
        )
        .returning();

      if (!inv) continue;

      await tx.insert(inventoryAuditLogs).values({
        id: `aud_${crypto.randomUUID()}`,
        storeId: res.storeId,
        productId: res.productId,
        reservationId: res.id,
        action: 'EXPIRE',
        deltaAvailable: res.qty,
        deltaReserved: -res.qty,
        deltaConfirmed: 0,
        availableAfter: inv.availableStock,
        reservedAfter: inv.reservedStock,
        confirmedAfter: inv.confirmedStock,
        actor: 'expiry-worker',
        correlationId: res.correlationId,
      });

      await tx.insert(outboxEvents).values(
        buildOutboxEvent({
          eventType: 'InventoryReservationExpired',
          aggregateId: res.id,
          aggregateType: 'Reservation',
          storeId: res.storeId,
          productId: res.productId,
          correlationId: res.correlationId,
          payload: {
            reservation_id: res.id,
            store_id: res.storeId,
            product_id: res.productId,
            qty: res.qty,
            available_after: inv.availableStock,
            reserved_after: inv.reservedStock,
            confirmed_after: inv.confirmedStock,
          },
        }),
      );

      coordinator.invalidateStoreCache(res.storeId);
      count += 1;
    }
    return count;
  });

  if (expiredCount > 0) {
    metrics.counters.reservationsExpired += expiredCount;
    logEvent({
      level: 'INFO',
      service: 'inventory-service',
      eventType: 'InventoryReservationExpired',
      message: `Expired ${expiredCount} stale reservation(s) and restored available stock`,
    });
  }
  return expiredCount;
}

export async function getInventorySnapshot(storeId: string, productId: string) {
  const [row] = await db
    .select({
      storeId: storeInventory.storeId,
      productId: storeInventory.productId,
      initialStock: storeInventory.initialStock,
      availableStock: storeInventory.availableStock,
      reservedStock: storeInventory.reservedStock,
      confirmedStock: storeInventory.confirmedStock,
      version: storeInventory.version,
      productName: products.name,
      priceCents: products.priceCents,
    })
    .from(storeInventory)
    .innerJoin(products, eq(storeInventory.productId, products.id))
    .where(and(eq(storeInventory.storeId, storeId), eq(storeInventory.productId, productId)))
    .limit(1);
  return row ?? null;
}

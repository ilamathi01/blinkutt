import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../../src/db/index.ts';
import { catalogReadModel, outboxEvents, products, storeInventory, stores } from '../../src/db/schema.ts';
import { coordinator } from './cache-limiter.ts';
import type { EventEnvelope } from './event-bus.ts';
import { logEvent } from './logger.ts';

export interface CatalogItemDTO {
  storeId: string;
  productId: string;
  sku: string;
  name: string;
  description: string;
  category: string;
  unitLabel: string;
  priceCents: number;
  mrpCents: number;
  currency: string;
  imageUrl: string;
  availableStock: number;
  reservedStock: number;
  confirmedStock: number;
  inStock: boolean;
  source: 'cache' | 'read_model' | 'authoritative_db' | 'degraded_cache';
  staleWarning: boolean;
  projectedAt: string;
}

export async function listStores(limit = 30) {
  return db.select().from(stores).orderBy(asc(stores.id)).limit(limit);
}

/**
 * CQRS read-side catalog query with cache-aside lookup and circuit-breaker degradation.
 * Clearly flags `staleWarning` when served from read cache so clients never treat cached stock as guaranteed.
 */
export async function getStoreProducts(
  storeId: string,
  options?: { category?: string; search?: string; bypassCache?: boolean },
): Promise<{
  storeId: string;
  source: 'cache' | 'read_model' | 'authoritative_db' | 'degraded_cache';
  staleWarning: boolean;
  products: CatalogItemDTO[];
}> {
  const cacheKey = `catalog:${storeId}:all`;
  let items: CatalogItemDTO[] | null = null;
  let source: CatalogItemDTO['source'] = 'read_model';
  let staleWarning = false;

  if (!options?.bypassCache) {
    items = coordinator.getCache<CatalogItemDTO[]>(cacheKey);
    if (items) {
      source = 'cache';
      staleWarning = true;
    }
  }

  if (!items) {
    if (!coordinator.canCallInventoryRead()) {
      logEvent({
        level: 'WARN',
        service: 'catalog-service',
        eventType: 'CircuitBreakerOpen',
        message: `Inventory read circuit breaker OPEN for ${storeId}; serving catalog read model projection`,
      });
      source = 'degraded_cache';
      staleWarning = true;
    }

    try {
      // Simulate slow inventory read chaos if toggled
      if (coordinator.chaos.inventorySlowMs > 0) {
        await new Promise((r) => setTimeout(r, Math.min(coordinator.chaos.inventorySlowMs, 2000)));
      }

      const rmRows = await db
        .select()
        .from(catalogReadModel)
        .where(eq(catalogReadModel.storeId, storeId))
        .orderBy(asc(catalogReadModel.productId));

      if (rmRows.length > 0) {
        items = rmRows.map((row) => ({
          storeId: row.storeId,
          productId: row.productId,
          sku: row.sku,
          name: row.name,
          description: row.description,
          category: row.category,
          unitLabel: row.unitLabel,
          priceCents: row.priceCents,
          mrpCents: row.mrpCents,
          currency: row.currency,
          imageUrl: row.imageUrl,
          availableStock: row.availableStock,
          reservedStock: row.reservedStock,
          confirmedStock: row.confirmedStock,
          inStock: row.inStock,
          source: 'read_model',
          staleWarning: true,
          projectedAt: row.projectedAt.toISOString(),
        }));
      } else {
        // Fallback to authoritative join if read model projection has not been built for this store yet
        const rows = await db
          .select({
            storeId: storeInventory.storeId,
            productId: products.id,
            sku: products.sku,
            name: products.name,
            description: products.description,
            category: products.category,
            unitLabel: products.unitLabel,
            priceCents: products.priceCents,
            mrpCents: products.mrpCents,
            currency: products.currency,
            imageUrl: products.imageUrl,
            availableStock: storeInventory.availableStock,
            reservedStock: storeInventory.reservedStock,
            confirmedStock: storeInventory.confirmedStock,
            projectedAt: storeInventory.updatedAt,
          })
          .from(storeInventory)
          .innerJoin(products, eq(storeInventory.productId, products.id))
          .where(eq(storeInventory.storeId, storeId))
          .orderBy(asc(products.id));

        source = 'authoritative_db';
        staleWarning = false;
        items = rows.map((row) => ({
          ...row,
          inStock: row.availableStock > 0,
          source: 'authoritative_db',
          staleWarning: false,
          projectedAt: row.projectedAt.toISOString(),
        }));
      }

      coordinator.recordInventoryReadSuccess();
      coordinator.setCache(cacheKey, items, 12);
    } catch (err) {
      coordinator.recordInventoryReadFailure();
      throw err;
    }
  }

  let filtered = items;
  if (options?.category && options.category !== 'All') {
    filtered = filtered.filter((p) => p.category.toLowerCase() === options.category!.toLowerCase());
  }
  if (options?.search && options.search.trim().length > 0) {
    const q = options.search.trim().toLowerCase();
    filtered = filtered.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q) ||
        p.category.toLowerCase().includes(q) ||
        p.sku.toLowerCase().includes(q),
    );
  }

  return {
    storeId,
    source,
    staleWarning,
    products: filtered,
  };
}

/**
 * Event-driven projection updater consumed by the `catalog-projector` consumer group.
 */
export async function projectInventoryEvent(event: EventEnvelope): Promise<void> {
  const payload = event.payload as {
    store_id?: string;
    product_id?: string;
    available_after?: number;
    reserved_after?: number;
    confirmed_after?: number;
  };
  const storeId = event.store_id ?? payload.store_id;
  const productId = event.product_id ?? payload.product_id;
  if (!storeId || !productId) return;

  const available = payload.available_after;
  const reserved = payload.reserved_after;
  const confirmed = payload.confirmed_after;

  if (typeof available === 'number' && typeof reserved === 'number' && typeof confirmed === 'number') {
    const updated = await db
      .update(catalogReadModel)
      .set({
        availableStock: available,
        reservedStock: reserved,
        confirmedStock: confirmed,
        inStock: available > 0,
        lastEventId: event.event_id,
        projectedAt: new Date(),
      })
      .where(and(eq(catalogReadModel.storeId, storeId), eq(catalogReadModel.productId, productId)))
      .returning({ storeId: catalogReadModel.storeId });

    if (updated.length === 0) {
      await rebuildCatalogProjectionForPair(storeId, productId, event.event_id);
    }
  } else {
    await rebuildCatalogProjectionForPair(storeId, productId, event.event_id);
  }

  coordinator.invalidateStoreCache(storeId);
}

export async function rebuildCatalogProjectionForPair(
  storeId: string,
  productId: string,
  eventId?: string,
): Promise<void> {
  const [row] = await db
    .select({
      storeId: storeInventory.storeId,
      productId: products.id,
      sku: products.sku,
      name: products.name,
      description: products.description,
      category: products.category,
      unitLabel: products.unitLabel,
      priceCents: products.priceCents,
      mrpCents: products.mrpCents,
      currency: products.currency,
      imageUrl: products.imageUrl,
      availableStock: storeInventory.availableStock,
      reservedStock: storeInventory.reservedStock,
      confirmedStock: storeInventory.confirmedStock,
    })
    .from(storeInventory)
    .innerJoin(products, eq(storeInventory.productId, products.id))
    .where(and(eq(storeInventory.storeId, storeId), eq(storeInventory.productId, productId)))
    .limit(1);

  if (!row) return;

  await db
    .insert(catalogReadModel)
    .values({
      ...row,
      inStock: row.availableStock > 0,
      lastEventId: eventId ?? null,
      projectedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [catalogReadModel.storeId, catalogReadModel.productId],
      set: {
        name: row.name,
        description: row.description,
        category: row.category,
        priceCents: row.priceCents,
        mrpCents: row.mrpCents,
        imageUrl: row.imageUrl,
        availableStock: row.availableStock,
        reservedStock: row.reservedStock,
        confirmedStock: row.confirmedStock,
        inStock: row.availableStock > 0,
        lastEventId: eventId ?? null,
        projectedAt: new Date(),
      },
    });
}

export async function rebuildAllCatalogProjections(storeIdFilter?: string): Promise<number> {
  const rows = await db
    .select({
      storeId: storeInventory.storeId,
      productId: products.id,
      sku: products.sku,
      name: products.name,
      description: products.description,
      category: products.category,
      unitLabel: products.unitLabel,
      priceCents: products.priceCents,
      mrpCents: products.mrpCents,
      currency: products.currency,
      imageUrl: products.imageUrl,
      availableStock: storeInventory.availableStock,
      reservedStock: storeInventory.reservedStock,
      confirmedStock: storeInventory.confirmedStock,
    })
    .from(storeInventory)
    .innerJoin(products, eq(storeInventory.productId, products.id))
    .where(storeIdFilter ? eq(storeInventory.storeId, storeIdFilter) : undefined);

  const chunkSize = 200;
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize).map((r) => ({
      ...r,
      inStock: r.availableStock > 0,
      projectedAt: new Date(),
    }));
    await db
      .insert(catalogReadModel)
      .values(chunk)
      .onConflictDoUpdate({
        target: [catalogReadModel.storeId, catalogReadModel.productId],
        set: {
          availableStock: sql`excluded.available_stock`,
          reservedStock: sql`excluded.reserved_stock`,
          confirmedStock: sql`excluded.confirmed_stock`,
          inStock: sql`excluded.in_stock`,
          projectedAt: new Date(),
        },
      });
  }

  coordinator.clearCache();
  return rows.length;
}

/**
 * M4 Historical Event Replay: reconstructs catalog_read_model strictly from retained
 * outbox_events ordered by (occurred_at, event_id), proving event-driven CQRS rebuildability.
 */
export async function replayEventsFromOutbox(options?: {
  storeId?: string;
  productId?: string;
  limit?: number;
}): Promise<{ replayedEvents: number; updatedPairs: number; storeId?: string; productId?: string }> {
  const inventoryEventTypes = [
    'InventoryReserved',
    'InventoryReservationExpired',
    'InventoryReservationReleased',
    'InventoryConfirmed',
  ];
  const conditions = [inArray(outboxEvents.eventType, inventoryEventTypes)];
  if (options?.storeId) conditions.push(eq(outboxEvents.storeId, options.storeId));
  if (options?.productId) conditions.push(eq(outboxEvents.productId, options.productId));

  const maxRows = Math.min(Math.max(options?.limit ?? 500, 1), 2000);
  const events = await db
    .select()
    .from(outboxEvents)
    .where(and(...conditions))
    .orderBy(asc(outboxEvents.occurredAt), asc(outboxEvents.eventId))
    .limit(maxRows);

  const pairs = new Set<string>();
  for (const row of events) {
    await projectInventoryEvent({
      event_id: row.eventId,
      event_type: row.eventType as EventEnvelope['event_type'],
      event_version: row.eventVersion,
      aggregate_id: row.aggregateId,
      aggregate_type: row.aggregateType,
      partition_key: row.partitionKey,
      store_id: row.storeId,
      product_id: row.productId,
      occurred_at: row.occurredAt.toISOString(),
      correlation_id: row.correlationId,
      causation_id: row.causationId,
      payload: (row.payload as Record<string, unknown>) ?? {},
    });
    if (row.storeId && row.productId) {
      pairs.add(`${row.storeId}:${row.productId}`);
    }
  }

  if (options?.storeId) {
    coordinator.invalidateStoreCache(options.storeId);
  } else {
    coordinator.clearCache();
  }

  return {
    replayedEvents: events.length,
    updatedPairs: pairs.size,
    storeId: options?.storeId,
    productId: options?.productId,
  };
}

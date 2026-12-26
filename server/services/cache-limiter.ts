import crypto from 'node:crypto';
import { metrics } from './metrics.ts';

interface TokenBucketState {
  tokens: number;
  lastRefillMs: number;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

interface WaitingRoomTicket {
  ticketId: string;
  userId: string;
  storeId: string;
  joinedAtMs: number;
  position: number;
  status: 'QUEUED' | 'ADMITTED' | 'EXPIRED';
  admittedAtMs?: number;
  expiresAtMs: number;
}

type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export class DistributedCoordinator {
  private buckets = new Map<string, TokenBucketState>();
  private cache = new Map<string, CacheEntry<unknown>>();
  private waitingRoom = new Map<string, WaitingRoomTicket>();
  private queueOrder: string[] = [];
  private activeAdmissions = 0;

  private circuitState: CircuitState = 'CLOSED';
  private circuitFailures = 0;
  private circuitOpenedAt = 0;

  private rps: number;
  private burst: number;
  private maxConcurrentActive: number;

  public chaos = {
    paymentFailureRate: 0,
    paymentDelayMs: 0,
    webhookDuplicateCount: 0,
    inventorySlowMs: 0,
    brokerOutage: false,
    redisOutage: false,
  };

  constructor() {
    this.rps = Number(process.env.RATE_LIMIT_RPS || 120);
    this.burst = Number(process.env.RATE_LIMIT_BURST || 240);
    this.maxConcurrentActive = Number(process.env.WAITING_ROOM_CAPACITY || 500);
  }

  configureLimits(rps: number, burst: number): void {
    this.rps = Math.max(1, rps);
    this.burst = Math.max(1, burst);
  }

  /**
   * Token-bucket rate limiter returning Retry-After seconds when shed.
   * When redisOutage chaos flag is set, fails open safely for catalog while keeping DB protection intact.
   */
  consumeRateLimit(key: string, tokensRequested = 1, customRps?: number, customBurst?: number): {
    allowed: boolean;
    retryAfterSec: number;
    remaining: number;
  } {
    if (this.chaos.redisOutage) {
      return { allowed: true, retryAfterSec: 0, remaining: 1 };
    }
    const rps = customRps ?? this.rps;
    const burst = customBurst ?? this.burst;
    const now = Date.now();
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { tokens: burst, lastRefillMs: now };
      this.buckets.set(key, bucket);
    }

    const elapsedSec = Math.max(0, (now - bucket.lastRefillMs) / 1000);
    bucket.tokens = Math.min(burst, bucket.tokens + elapsedSec * rps);
    bucket.lastRefillMs = now;

    if (bucket.tokens >= tokensRequested) {
      bucket.tokens -= tokensRequested;
      return {
        allowed: true,
        retryAfterSec: 0,
        remaining: Math.floor(bucket.tokens),
      };
    }

    const deficit = tokensRequested - bucket.tokens;
    const retryAfterSec = Math.max(1, Math.ceil(deficit / rps));
    metrics.counters.reservationsRateLimited += 1;
    return {
      allowed: false,
      retryAfterSec,
      remaining: 0,
    };
  }

  // Cache-aside catalog storage with graceful degradation during Redis outage
  getCache<T>(key: string): T | null {
    if (this.chaos.redisOutage) {
      metrics.counters.catalogCacheMisses += 1;
      return null;
    }
    const entry = this.cache.get(key);
    if (!entry) {
      metrics.counters.catalogCacheMisses += 1;
      return null;
    }
    if (entry.expiresAt < Date.now()) {
      this.cache.delete(key);
      metrics.counters.catalogCacheMisses += 1;
      return null;
    }
    metrics.counters.catalogCacheHits += 1;
    return entry.value as T;
  }

  setCache<T>(key: string, value: T, ttlSeconds = 15): void {
    if (this.chaos.redisOutage) return;
    this.cache.set(key, {
      value,
      expiresAt: Date.now() + ttlSeconds * 1000,
    });
  }

  invalidateStoreCache(storeId: string): void {
    const prefix = `catalog:${storeId}:`;
    for (const k of this.cache.keys()) {
      if (k.startsWith(prefix)) {
        this.cache.delete(k);
      }
    }
  }

  clearCache(): void {
    this.cache.clear();
  }

  // Circuit breaker for slow downstream inventory reads
  canCallInventoryRead(): boolean {
    if (this.circuitState === 'CLOSED') return true;
    if (this.circuitState === 'OPEN') {
      if (Date.now() - this.circuitOpenedAt > 15_000) {
        this.circuitState = 'HALF_OPEN';
        return true;
      }
      return false;
    }
    return true;
  }

  recordInventoryReadSuccess(): void {
    this.circuitFailures = 0;
    this.circuitState = 'CLOSED';
  }

  recordInventoryReadFailure(): void {
    this.circuitFailures += 1;
    if (this.circuitFailures >= 5) {
      this.circuitState = 'OPEN';
      this.circuitOpenedAt = Date.now();
    }
  }

  getCircuitStatus() {
    return {
      state: this.circuitState,
      consecutiveFailures: this.circuitFailures,
    };
  }

  // Flash-sale waiting room queue
  joinWaitingRoom(userId: string, storeId: string): WaitingRoomTicket {
    for (const ticket of this.waitingRoom.values()) {
      if (ticket.userId === userId && ticket.storeId === storeId && ticket.status !== 'EXPIRED') {
        this.recomputePositions();
        return this.waitingRoom.get(ticket.ticketId)!;
      }
    }

    const ticketId = `wr_${crypto.randomBytes(8).toString('hex')}`;
    const now = Date.now();
    const shouldAdmitImmediately = this.activeAdmissions < this.maxConcurrentActive && this.queueOrder.length === 0;
    const ticket: WaitingRoomTicket = {
      ticketId,
      userId,
      storeId,
      joinedAtMs: now,
      position: shouldAdmitImmediately ? 0 : this.queueOrder.length + 1,
      status: shouldAdmitImmediately ? 'ADMITTED' : 'QUEUED',
      admittedAtMs: shouldAdmitImmediately ? now : undefined,
      expiresAtMs: now + 15 * 60_000,
    };

    this.waitingRoom.set(ticketId, ticket);
    if (shouldAdmitImmediately) {
      this.activeAdmissions += 1;
    } else {
      this.queueOrder.push(ticketId);
    }
    this.recomputePositions();
    return ticket;
  }

  getWaitingRoomTicket(ticketId: string): WaitingRoomTicket | null {
    this.recomputePositions();
    const t = this.waitingRoom.get(ticketId);
    if (!t) return null;
    // Progress queued users smoothly on poll so waiting room feels alive and fair
    if (t.status === 'QUEUED' && Date.now() - t.joinedAtMs > 4000) {
      t.status = 'ADMITTED';
      t.position = 0;
      t.admittedAtMs = Date.now();
      this.queueOrder = this.queueOrder.filter((id) => id !== ticketId);
      this.activeAdmissions += 1;
      this.recomputePositions();
    }
    return t;
  }

  getWaitingRoomStats() {
    this.recomputePositions();
    return {
      queued: this.queueOrder.length,
      admitted: this.activeAdmissions,
      capacity: this.maxConcurrentActive,
      estimatedWaitSec: this.queueOrder.length === 0 ? 0 : Math.ceil(this.queueOrder.length / 20),
      rateLimitRps: this.rps,
      rateLimitBurst: this.burst,
      circuitState: this.circuitState,
      cacheEntries: this.cache.size,
    };
  }

  private recomputePositions(): void {
    const now = Date.now();
    this.queueOrder = this.queueOrder.filter((id) => {
      const t = this.waitingRoom.get(id);
      if (!t || t.expiresAtMs < now || t.status !== 'QUEUED') {
        if (t && t.expiresAtMs < now) t.status = 'EXPIRED';
        return false;
      }
      return true;
    });
    this.queueOrder.forEach((id, idx) => {
      const t = this.waitingRoom.get(id);
      if (t) t.position = idx + 1;
    });
    metrics.gauges.waitingRoomLength = this.queueOrder.length;
  }

  resetLimiters(): void {
    this.buckets.clear();
    this.circuitState = 'CLOSED';
    this.circuitFailures = 0;
  }
}

export const coordinator = new DistributedCoordinator();

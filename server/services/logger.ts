import crypto from 'node:crypto';
import { db } from '../../src/db/index.ts';
import { structuredLogs } from '../../src/db/schema.ts';

export type LogLevel = 'INFO' | 'WARN' | 'ERROR';

export interface StructuredLogInput {
  level: LogLevel;
  service: string;
  eventType: string;
  message: string;
  traceId?: string;
  correlationId?: string;
  requestId?: string;
  userId?: string | null;
  orderId?: string | null;
  metadata?: Record<string, unknown>;
}

const REDACTED_KEYS = new Set([
  'authorization',
  'token',
  'password',
  'secret',
  'x-signature',
  'signature',
  'apikey',
  'api_key',
  'cookie',
  'set-cookie',
]);

function sanitizeMetadata(input?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!input) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (REDACTED_KEYS.has(k.toLowerCase())) {
      out[k] = '[REDACTED]';
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = sanitizeMetadata(v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

const ringBuffer: Array<{
  id: string;
  timestamp: string;
  level: LogLevel;
  service: string;
  traceId: string;
  correlationId: string;
  requestId: string;
  userId: string | null;
  orderId: string | null;
  eventType: string;
  message: string;
  metadata: Record<string, unknown> | null;
}> = [];

const MAX_RING_BUFFER = 500;
let pendingInserts: Array<typeof structuredLogs.$inferInsert> = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let persistenceEnabled = true;

export function setLogPersistence(enabled: boolean): void {
  persistenceEnabled = enabled;
}

async function flushLogs(): Promise<void> {
  if (pendingInserts.length === 0) return;
  const batch = pendingInserts.splice(0, 100);
  try {
    await db.insert(structuredLogs).values(batch);
  } catch {
    // Keep ring buffer intact; avoid recursive logging on DB failure.
  }
}

export function logEvent(entry: StructuredLogInput): void {
  const id = `log_${crypto.randomUUID()}`;
  const timestamp = new Date();
  const traceId = entry.traceId ?? crypto.randomBytes(8).toString('hex');
  const correlationId = entry.correlationId ?? traceId;
  const requestId = entry.requestId ?? `req_${crypto.randomBytes(6).toString('hex')}`;
  const safeMeta = sanitizeMetadata(entry.metadata) ?? null;

  const record = {
    id,
    timestamp: timestamp.toISOString(),
    level: entry.level,
    service: entry.service,
    traceId,
    correlationId,
    requestId,
    userId: entry.userId ?? null,
    orderId: entry.orderId ?? null,
    eventType: entry.eventType,
    message: entry.message,
    metadata: safeMeta,
  };

  ringBuffer.push(record);
  if (ringBuffer.length > MAX_RING_BUFFER) {
    ringBuffer.shift();
  }

  const stdoutLine = JSON.stringify({
    timestamp: record.timestamp,
    level: record.level,
    service: record.service,
    trace_id: record.traceId,
    correlation_id: record.correlationId,
    request_id: record.requestId,
    user_id: record.userId ?? undefined,
    order_id: record.orderId ?? undefined,
    event_type: record.eventType,
    message: record.message,
    metadata: record.metadata ?? undefined,
  });

  if (entry.level === 'ERROR') {
    console.error(stdoutLine);
  } else if (entry.level === 'WARN') {
    console.warn(stdoutLine);
  } else {
    console.log(stdoutLine);
  }

  if (persistenceEnabled) {
    pendingInserts.push({
      id,
      timestamp,
      level: entry.level,
      service: entry.service,
      traceId,
      correlationId,
      requestId,
      userId: entry.userId ?? null,
      orderId: entry.orderId ?? null,
      eventType: entry.eventType,
      message: entry.message,
      metadata: safeMeta,
    });

    if (pendingInserts.length >= 20) {
      void flushLogs();
    } else if (!flushTimer) {
      flushTimer = setTimeout(() => {
        flushTimer = null;
        void flushLogs();
      }, 800);
    }
  }
}

export function getRecentMemoryLogs(limit = 100) {
  return ringBuffer.slice(-limit).reverse();
}

export async function flushLogsNow(): Promise<void> {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  await flushLogs();
}

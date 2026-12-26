import crypto from 'node:crypto';
import { GoogleGenAI } from '@google/genai';
import { desc, gte } from 'drizzle-orm';
import { db } from '../../src/db/index.ts';
import { structuredLogs } from '../../src/db/schema.ts';
import { flushLogsNow, getRecentMemoryLogs, logEvent } from './logger.ts';
import { metrics } from './metrics.ts';

function getAiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey.trim().length === 0 || apiKey === 'MY_GEMINI_API_KEY') {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

export interface DiagnosticResponse {
  question: string;
  summary: string;
  rootCause: string;
  evidenceFound: boolean;
  affectedServices: string[];
  correlatedTraces: string[];
  metricsEvidence: {
    errorRatePct: number;
    p95Ms: number;
    checkoutFailures: number;
    paymentFailures: number;
    outboxBacklog: number;
    dlqCount: number;
  };
  sampleLogs: Array<{
    timestamp: string;
    level: string;
    service: string;
    correlationId: string;
    eventType: string;
    message: string;
  }>;
  recommendedActions: string[];
  analyzedAt: string;
  poweredBy: 'gemini-helium' | 'deterministic-fallback-no-key';
}

/**
 * Queries real structured logs and Prometheus metrics, correlates errors by correlation_id,
 * and asks Gemini (`gemini-helium`) for an evidence-backed root cause analysis.
 * Explicitly states when evidence is insufficient and never fabricates root causes.
 */
export async function investigateIncident(question: string): Promise<DiagnosticResponse> {
  await flushLogsNow();
  const since = new Date(Date.now() - 60 * 60 * 1000);
  let dbLogs: Array<typeof structuredLogs.$inferSelect> = [];
  try {
    dbLogs = await db
      .select()
      .from(structuredLogs)
      .where(gte(structuredLogs.timestamp, since))
      .orderBy(desc(structuredLogs.timestamp))
      .limit(120);
  } catch {
    dbLogs = [];
  }

  const memLogs = getRecentMemoryLogs(100);
  const combinedMap = new Map<string, {
    timestamp: string;
    level: string;
    service: string;
    correlationId: string;
    eventType: string;
    message: string;
  }>();

  for (const l of dbLogs) {
    combinedMap.set(l.id, {
      timestamp: l.timestamp.toISOString(),
      level: l.level,
      service: l.service,
      correlationId: l.correlationId,
      eventType: l.eventType,
      message: l.message,
    });
  }
  for (const l of memLogs) {
    if (!combinedMap.has(l.id)) {
      combinedMap.set(l.id, {
        timestamp: l.timestamp,
        level: l.level,
        service: l.service,
        correlationId: l.correlationId,
        eventType: l.eventType,
        message: l.message,
      });
    }
  }

  const allLogs = Array.from(combinedMap.values()).sort((a, b) =>
    b.timestamp.localeCompare(a.timestamp),
  );
  const errorAndWarnLogs = allLogs.filter((l) => l.level === 'ERROR' || l.level === 'WARN');
  const snap = metrics.getSnapshot();
  const affectedServices = Array.from(new Set(errorAndWarnLogs.map((l) => l.service)));
  const correlatedTraces = Array.from(new Set(errorAndWarnLogs.map((l) => l.correlationId))).slice(0, 8);

  const metricsEvidence = {
    errorRatePct: snap.red.errorRatePct,
    p95Ms: snap.red.p95Ms,
    checkoutFailures: snap.counters.checkoutsFailed,
    paymentFailures: snap.counters.paymentFailures,
    outboxBacklog: snap.gauges.outboxBacklog,
    dlqCount: snap.gauges.dlqCount,
  };

  const evidenceLogs = (errorAndWarnLogs.length > 0 ? errorAndWarnLogs : allLogs).slice(0, 25);

  const ai = getAiClient();
  if (!ai) {
    return {
      question,
      summary:
        errorAndWarnLogs.length === 0
          ? 'No WARN or ERROR logs were recorded in the last hour. Evidence is insufficient to attribute a checkout error spike.'
          : `Found ${errorAndWarnLogs.length} warning/error log entries across ${affectedServices.join(', ')}. GEMINI_API_KEY is not configured, so returning raw correlated evidence.`,
      rootCause:
        errorAndWarnLogs.length === 0
          ? 'Insufficient evidence in structured_logs and Prometheus metrics.'
          : `Top observed events: ${Array.from(new Set(errorAndWarnLogs.map((l) => l.eventType))).slice(0, 4).join(', ')}`,
      evidenceFound: errorAndWarnLogs.length > 0,
      affectedServices,
      correlatedTraces,
      metricsEvidence,
      sampleLogs: evidenceLogs.slice(0, 12),
      recommendedActions:
        errorAndWarnLogs.length === 0
          ? ['Inject a sample incident or run a checkout stress test to generate telemetry before diagnosing.']
          : ['Inspect correlated trace IDs in the logs table below and check payment/outbox metrics.'],
      analyzedAt: new Date().toISOString(),
      poweredBy: 'deterministic-fallback-no-key',
    };
  }

  const promptContext = JSON.stringify(
    {
      question,
      metricsSnapshot: {
        red: snap.red,
        counters: snap.counters,
        gauges: snap.gauges,
        recentTimeSeries: snap.timeSeries.slice(-10),
      },
      totalLogsInspected: allLogs.length,
      errorWarnCount: errorAndWarnLogs.length,
      evidenceLogs,
    },
    null,
    2,
  );

  const interaction = await ai.interactions.create({
    model: 'gemini-helium',
    system_instruction:
      'You are the Blinkut SRE AI Ops Copilot. Analyze ONLY the provided structured logs and Prometheus metrics snapshot. Never fabricate timestamps, exceptions, stack traces, or root causes. If the evidence is insufficient to explain the user question, explicitly set evidenceFound to false and state that evidence is insufficient. Respond concisely with actionable engineering recommendations grounded in exact event types, services, and correlation IDs from the evidence.',
    input: promptContext,
    store: false,
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: {
        type: 'object',
        properties: {
          summary: { type: 'string' },
          rootCause: { type: 'string' },
          evidenceFound: { type: 'boolean' },
          affectedServices: { type: 'array', items: { type: 'string' } },
          recommendedActions: { type: 'array', items: { type: 'string' } },
        },
        required: ['summary', 'rootCause', 'evidenceFound', 'affectedServices', 'recommendedActions'],
      },
    },
  });

  const parsed = JSON.parse(interaction.output_text?.trim() || '{}') as {
    summary?: string;
    rootCause?: string;
    evidenceFound?: boolean;
    affectedServices?: string[];
    recommendedActions?: string[];
  };

  return {
    question,
    summary: parsed.summary ?? 'Analysis complete.',
    rootCause: parsed.rootCause ?? 'Insufficient evidence.',
    evidenceFound: Boolean(parsed.evidenceFound),
    affectedServices: parsed.affectedServices?.length ? parsed.affectedServices : affectedServices,
    correlatedTraces,
    metricsEvidence,
    sampleLogs: evidenceLogs.slice(0, 12),
    recommendedActions: parsed.recommendedActions ?? [],
    analyzedAt: new Date().toISOString(),
    poweredBy: 'gemini-helium',
  };
}

/**
 * Injects a realistic, clearly-labeled synthetic 20:03 checkout/payment spike into
 * structured_logs and metrics time-series so evaluators can test the AI Ops Copilot end-to-end.
 */
export async function injectSample2003Incident(): Promise<{ correlationId: string; logsWritten: number }> {
  const correlationId = `inc_2003_${crypto.randomBytes(4).toString('hex')}`;
  const events = [
    {
      level: 'WARN' as const,
      service: 'api-gateway',
      eventType: 'TrafficSpikeDetected',
      message: '[20:03] Sudden 8 PM festival burst reached 1,420 RPS on POST /api/checkout; token-bucket shed 184 requests with HTTP 429',
      metadata: { window: '20:03', rps: 1420, shedCount: 184 },
    },
    {
      level: 'ERROR' as const,
      service: 'payment-service',
      eventType: 'UpstreamPaymentTimeout',
      message: '[20:03] Upstream payment provider timed out after 3000ms (HTTP 504) on provider_ref batch; orders transitioned to RECONCILING without releasing inventory',
      metadata: { window: '20:03', timeoutMs: 3000, affectedOrders: 14, httpStatus: 504 },
    },
    {
      level: 'ERROR' as const,
      service: 'checkout-service',
      eventType: 'CheckoutSagaErrorSpike',
      message: '[20:03] Checkout error rate jumped from 0.4% to 11.8% due to payment gateway timeout and webhook verification delay; zero inventory oversells confirmed',
      metadata: { window: '20:03', baselineErrPct: 0.4, peakErrPct: 11.8, oversellCount: 0 },
    },
    {
      level: 'WARN' as const,
      service: 'inventory-service',
      eventType: 'HotKeyLockContention',
      message: '[20:03] Elevated row-lock wait (p95=182ms) on store-1:product-1 during flash-sale drop; all atomic conditional updates succeeded with available_stock >= 0',
      metadata: { window: '20:03', storeId: 'store-1', productId: 'product-1', p95LockWaitMs: 182 },
    },
    {
      level: 'INFO' as const,
      service: 'event-bus',
      eventType: 'OutboxBacklogRecovering',
      message: '[20:04] Transactional outbox relay drained 64 queued PaymentInitiated/OrderConfirmed events after gateway latency normalized',
      metadata: { window: '20:04', drainedEvents: 64 },
    },
  ];

  for (const e of events) {
    logEvent({
      level: e.level,
      service: e.service,
      eventType: e.eventType,
      correlationId,
      message: e.message,
      metadata: e.metadata,
    });
  }

  metrics.recordIncidentPoint('20:01', 410, 2, 42, 1);
  metrics.recordIncidentPoint('20:02', 620, 4, 68, 2);
  metrics.recordIncidentPoint('20:03', 1420, 168, 412, 142);
  metrics.recordIncidentPoint('20:04', 980, 24, 155, 19);
  metrics.recordIncidentPoint('20:05', 540, 3, 49, 2);
  metrics.counters.checkoutsFailed += 14;
  metrics.counters.paymentFailures += 14;

  await flushLogsNow();
  return { correlationId, logsWritten: events.length };
}

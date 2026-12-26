import crypto from 'node:crypto';
import { metrics } from './metrics.ts';

// Secret read strictly from environment variable; runtime CSPRNG fallback only when unset in dev preview
const EPHEMERAL_DEV_WEBHOOK_SECRET = crypto.randomBytes(32).toString('hex');

export function getWebhookSecret(): string {
  const configured = process.env.PAYMENT_WEBHOOK_SECRET;
  if (configured && configured.trim().length > 0) {
    return configured.trim();
  }
  return EPHEMERAL_DEV_WEBHOOK_SECRET;
}

export function getWebhookMaxSkewSeconds(): number {
  return Number(process.env.WEBHOOK_MAX_SKEW_SECONDS || 300);
}

/**
 * Generates Stripe-style X-Signature header: t=<unix_seconds>,v1=<hex HMAC-SHA256>
 * Signed payload format: "<t>.<rawBody>"
 */
export function signPaymentWebhook(rawBody: string, timestampSec?: number, secretOverride?: string): string {
  const t = timestampSec ?? Math.floor(Date.now() / 1000);
  const secret = secretOverride ?? getWebhookSecret();
  const digest = crypto
    .createHmac('sha256', secret)
    .update(`${t}.${rawBody}`)
    .digest('hex');
  return `t=${t},v1=${digest}`;
}

export interface WebhookVerifyResult {
  valid: boolean;
  reason?: string;
  timestampSec?: number;
}

/**
 * Verifies X-Signature strictly against the raw request body buffer using timing-safe comparison
 * and enforces replay-window skew protection.
 */
export function verifyPaymentWebhookSignature(
  rawBody: Buffer | string,
  signatureHeader: string | undefined,
  maxSkewSeconds = getWebhookMaxSkewSeconds(),
  secretOverride?: string,
): WebhookVerifyResult {
  if (!signatureHeader || signatureHeader.trim().length === 0) {
    metrics.counters.paymentWebhooksInvalidSig += 1;
    return { valid: false, reason: 'Missing X-Signature header' };
  }

  const parts = new Map<string, string>();
  for (const segment of signatureHeader.split(',')) {
    const idx = segment.indexOf('=');
    if (idx > 0) {
      parts.set(segment.slice(0, idx).trim(), segment.slice(idx + 1).trim());
    }
  }

  const tRaw = parts.get('t');
  const v1 = parts.get('v1');
  if (!tRaw || !v1 || !/^\d+$/.test(tRaw) || !/^[a-fA-F0-9]{64}$/.test(v1)) {
    metrics.counters.paymentWebhooksInvalidSig += 1;
    return { valid: false, reason: 'Malformed X-Signature header (expected t=<unix>,v1=<hex>)' };
  }

  const timestampSec = Number(tRaw);
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - timestampSec) > maxSkewSeconds) {
    metrics.counters.paymentWebhooksInvalidSig += 1;
    return { valid: false, reason: `Webhook timestamp outside allowed ${maxSkewSeconds}s replay window` };
  }

  const secret = secretOverride ?? getWebhookSecret();
  const payloadStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody;
  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(`${timestampSec}.${payloadStr}`)
    .digest('hex');

  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const providedBuf = Buffer.from(v1, 'hex');

  if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    metrics.counters.paymentWebhooksInvalidSig += 1;
    return { valid: false, reason: 'Invalid webhook HMAC-SHA256 signature' };
  }

  return { valid: true, timestampSec };
}

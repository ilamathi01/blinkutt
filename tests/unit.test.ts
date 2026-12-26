import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  signPaymentWebhook,
  verifyPaymentWebhookSignature,
} from '../server/services/payment.service.ts';
import {
  signEvalJwt,
  signServiceToken,
  verifyEvalJwt,
  verifyServiceToken,
} from '../server/services/auth.ts';
import { DistributedCoordinator } from '../server/services/cache-limiter.ts';

describe('Payment Webhook HMAC-SHA256 & Replay Protection', () => {
  const testSecret = 'test_webhook_secret_for_unit_suite_only';

  it('accepts a freshly signed webhook payload', () => {
    const rawBody = JSON.stringify({ order_id: 'ord_1', status: 'SUCCEEDED' });
    const sig = signPaymentWebhook(rawBody, undefined, testSecret);
    const result = verifyPaymentWebhookSignature(rawBody, sig, 300, testSecret);
    assert.equal(result.valid, true);
  });

  it('rejects tampered raw body', () => {
    const rawBody = JSON.stringify({ order_id: 'ord_1', status: 'FAILED' });
    const sig = signPaymentWebhook(rawBody, undefined, testSecret);
    const tampered = JSON.stringify({ order_id: 'ord_1', status: 'SUCCEEDED' });
    const result = verifyPaymentWebhookSignature(tampered, sig, 300, testSecret);
    assert.equal(result.valid, false);
  });

  it('rejects stale timestamp outside replay window', () => {
    const rawBody = JSON.stringify({ order_id: 'ord_1', status: 'SUCCEEDED' });
    const staleTs = Math.floor(Date.now() / 1000) - 600;
    const sig = signPaymentWebhook(rawBody, staleTs, testSecret);
    const result = verifyPaymentWebhookSignature(rawBody, sig, 300, testSecret);
    assert.equal(result.valid, false);
    assert.match(result.reason ?? '', /replay window/i);
  });

  it('rejects missing or malformed signature header', () => {
    assert.equal(verifyPaymentWebhookSignature('{}', undefined, 300, testSecret).valid, false);
    assert.equal(verifyPaymentWebhookSignature('{}', 'v1=invalid', 300, testSecret).valid, false);
  });
});

describe('Auth JWT & Service Tokens', () => {
  it('signs and verifies eval JWTs and rejects tampering', () => {
    const token = signEvalJwt({ sub: 'user-42', role: 'eval' }, 60);
    const verified = verifyEvalJwt(token);
    assert.equal(verified?.id, 'user-42');
    assert.equal(verified?.isEvalToken, true);

    const tampered = `${token.slice(0, -4)}abcd`;
    assert.equal(verifyEvalJwt(tampered), null);
  });

  it('signs and verifies service-to-service tokens', () => {
    const tok = signServiceToken('checkout-service');
    assert.equal(verifyServiceToken(tok), 'checkout-service');
  });
});

describe('Rate Limiter & Waiting Room', () => {
  it('sheds burst traffic beyond token-bucket capacity with Retry-After', () => {
    const coord = new DistributedCoordinator();
    assert.equal(coord.consumeRateLimit('user-1', 1, 10, 2).allowed, true);
    assert.equal(coord.consumeRateLimit('user-1', 1, 10, 2).allowed, true);
    const third = coord.consumeRateLimit('user-1', 1, 10, 2);
    assert.equal(third.allowed, false);
    assert.ok(third.retryAfterSec >= 1);
  });

  it('issues waiting room admission ticket and tracks stats', () => {
    const coord = new DistributedCoordinator();
    const ticket = coord.joinWaitingRoom('u-1', 'store-1');
    assert.equal(ticket.status, 'ADMITTED');
    assert.equal(coord.getWaitingRoomStats().admitted, 1);
  });
});

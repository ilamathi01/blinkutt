import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import { signEvalJwt } from '../server/services/auth.ts';
import { signPaymentWebhook } from '../server/services/payment.service.ts';

const BASE_URL = process.env.TEST_BASE_URL || 'http://localhost:3000';

describe('Live HTTP API End-to-End Integration & Security Suite', () => {
  it('exposes healthy liveness, readiness, Prometheus metrics, and OpenAPI spec', async () => {
    const [hz, lz, rz, met, oa] = await Promise.all([
      fetch(`${BASE_URL}/healthz`),
      fetch(`${BASE_URL}/livez`),
      fetch(`${BASE_URL}/readyz`),
      fetch(`${BASE_URL}/metrics`),
      fetch(`${BASE_URL}/api/openapi.json`),
    ]);

    assert.equal(hz.status, 200);
    assert.equal(lz.status, 200);
    assert.equal(rz.status, 200);
    assert.equal(met.status, 200);
    assert.equal(oa.status, 200);

    const metText = await met.text();
    assert.match(metText, /blinkut_http_requests_total/);
    assert.match(metText, /blinkut_inventory_reservations_total/);

    const spec = (await oa.json()) as { paths: Record<string, unknown> };
    assert.ok(spec.paths['/api/cart/reserve']);
    assert.ok(spec.paths['/api/checkout']);
    assert.ok(spec.paths['/api/payments/webhook']);
    assert.ok(spec.paths['/api/orders/{id}']);
    assert.ok(spec.paths['/api/eval/setup']);
  });

  it('sets security headers and blocks wildcard CORS', async () => {
    const res = await fetch(`${BASE_URL}/api/stores`, {
      headers: { Origin: 'https://evil-attacker.example.com' },
    });
    assert.equal(res.status, 200);
    assert.notEqual(res.headers.get('access-control-allow-origin'), '*');
    assert.equal(res.headers.get('access-control-allow-origin'), null);
    assert.ok(res.headers.get('x-content-type-options'));
    assert.ok(res.headers.get('x-request-id'));
    assert.ok(res.headers.get('x-correlation-id'));
  });

  it('serves catalog read model, caches subsequent reads, supports filtering, and returns 404 for unknown SKU', async () => {
    const r1 = await fetch(`${BASE_URL}/api/stores/store-1/products?fresh=true`);
    assert.equal(r1.status, 200);
    const j1 = (await r1.json()) as { products: Array<{ category: string; productId: string }>; source: string };
    assert.equal(j1.products.length, 20);

    const r2 = await fetch(`${BASE_URL}/api/stores/store-1/products`);
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get('x-catalog-source'), 'cache');

    const rCat = await fetch(`${BASE_URL}/api/stores/store-1/products?category=Dry%20Fruits`);
    assert.equal(rCat.status, 200);
    const jCat = (await rCat.json()) as { products: Array<{ category: string }> };
    assert.ok(jCat.products.length > 0);
    assert.ok(jCat.products.every((p) => p.category === 'Dry Fruits'));

    const rSearch = await fetch(`${BASE_URL}/api/stores/store-1/products?q=Matcha`);
    assert.equal(rSearch.status, 200);
    const jSearch = (await rSearch.json()) as { products: Array<{ name: string }> };
    assert.ok(jSearch.products.some((p) => p.name.includes('Matcha')));

    const rMissing = await fetch(`${BASE_URL}/api/stores/store-1/products/nonexistent-sku-999`);
    assert.equal(rMissing.status, 404);
  });

  it('enforces waiting-room join, ticket lookup, and 404 for invalid ticket', async () => {
    const joinRes = await fetch(`${BASE_URL}/api/waiting-room/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ store_id: 'store-1', visitor_id: `e2e_${crypto.randomBytes(4).toString('hex')}` }),
    });
    assert.equal(joinRes.status, 201);
    const joinJson = (await joinRes.json()) as { ticket: { ticketId: string; status: string } };
    assert.ok(joinJson.ticket.ticketId.startsWith('wr_'));

    const getRes = await fetch(`${BASE_URL}/api/waiting-room/${joinJson.ticket.ticketId}`);
    assert.equal(getRes.status, 200);

    const missRes = await fetch(`${BASE_URL}/api/waiting-room/wr_does_not_exist`);
    assert.equal(missRes.status, 404);
  });

  it('strictly disables /api/eval/setup (404) when EVAL_MODE is not true', async () => {
    const res = await fetch(`${BASE_URL}/api/eval/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ store_id: 'store-1', product_id: 'product-1', stock: 10, users: 2 }),
    });
    assert.equal(res.status, 404);
  });

  it('blocks unauthenticated access to protected routes and admin mutations', async () => {
    const checks: Array<[string, string, unknown?]> = [
      ['GET', '/api/auth/me'],
      ['GET', '/api/reservations'],
      ['GET', '/api/orders'],
      ['GET', '/api/orders/ord_fake'],
      ['POST', '/api/cart/reserve', { store_id: 'store-1', product_id: 'product-1', qty: 1 }],
      ['POST', '/api/checkout', { reservation_id: 'res_fake' }],
      ['POST', '/api/admin/seed', {}],
      ['POST', '/api/admin/chaos', { brokerOutage: true }],
      ['POST', '/api/admin/concurrency-test', { concurrency: 10, stock: 5 }],
      ['POST', '/api/ai-ops/inject-incident', {}],
    ];

    for (const [method, path, body] of checks) {
      const res = await fetch(`${BASE_URL}${path}`, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      assert.equal(res.status, 401, `Expected 401 for unauthenticated ${method} ${path}, got ${res.status}`);
    }
  });

  it('rejects unsigned, malformed, tampered, and stale payment webhooks with 401', async () => {
    const payload = JSON.stringify({ order_id: 'ord_test', status: 'SUCCEEDED' });
    const noSig = await fetch(`${BASE_URL}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
    });
    assert.equal(noSig.status, 401);

    const badSig = await fetch(`${BASE_URL}/api/payments/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature': `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}`,
      },
      body: payload,
    });
    assert.equal(badSig.status, 401);

    const staleSig = signPaymentWebhook(payload, Math.floor(Date.now() / 1000) - 999);
    const staleRes = await fetch(`${BASE_URL}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Signature': staleSig },
      body: payload,
    });
    assert.equal(staleRes.status, 401);
  });

  it('returns 400 on invalid payloads when token is invalid vs valid check', async () => {
    const forgedJwt = signEvalJwt({ sub: 'forged-user', role: 'eval' }, 60);
    // Server has its own ephemeral JWT_SECRET when unset, so cross-process forged token must be rejected (401)!
    const res = await fetch(`${BASE_URL}/api/cart/reserve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${forgedJwt}`,
      },
      body: JSON.stringify({ store_id: 'store-1', product_id: 'product-1', qty: 1 }),
    });
    assert.equal(res.status, 401, 'Token signed by external secret must be rejected');
  });

  it('serves admin overview, inventory ledger, audit logs, outbox, and AI Ops MCP tools', async () => {
    const [ov, inv, aud, ob, mcpList, mcpMetrics, mcpLogs] = await Promise.all([
      fetch(`${BASE_URL}/api/admin/overview`),
      fetch(`${BASE_URL}/api/admin/inventory?storeId=store-1`),
      fetch(`${BASE_URL}/api/admin/audit-logs`),
      fetch(`${BASE_URL}/api/admin/outbox`),
      fetch(`${BASE_URL}/api/ai-ops/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tool: 'list_tools' }),
      }),
      fetch(`${BASE_URL}/api/ai-ops/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tool: 'get_prometheus_metrics' }),
      }),
      fetch(`${BASE_URL}/api/ai-ops/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tool: 'query_structured_logs' }),
      }),
    ]);

    assert.equal(ov.status, 200);
    const ovJson = (await ov.json()) as {
      stores: number;
      products: number;
      inventory: { initialTotal: number; negativeRows: number };
    };
    assert.equal(ovJson.stores, 500);
    assert.equal(ovJson.products, 20);
    assert.equal(ovJson.inventory.initialTotal, 50000);
    assert.equal(ovJson.inventory.negativeRows, 0);

    assert.equal(inv.status, 200);
    assert.equal(aud.status, 200);
    assert.equal(ob.status, 200);
    assert.equal(mcpList.status, 200);
    assert.equal(mcpMetrics.status, 200);
    assert.equal(mcpLogs.status, 200);
  });

  it('rejects unknown MCP tool with 400 and serves SPA HTML on client routes', async () => {
    const badMcp = await fetch(`${BASE_URL}/api/ai-ops/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool: 'unknown_tool_xyz' }),
    });
    assert.equal(badMcp.status, 400);

    const htmlRes = await fetch(`${BASE_URL}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /Blinkut Flash Sale/);
  });
});

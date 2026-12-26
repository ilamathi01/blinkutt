import http from 'k6/http';
import { check, sleep } from 'k6';
import crypto from 'k6/crypto';
import { Counter, Rate, Trend } from 'k6/metrics';

const BASE_URL = __ENV.BASE_URL || 'http://localhost:3000';
const WEBHOOK_SECRET = __ENV.PAYMENT_WEBHOOK_SECRET || '';
const STORE_ID = __ENV.STORE_ID || 'store-1';
const PRODUCT_ID = __ENV.PRODUCT_ID || 'product-1';
const INITIAL_STOCK = Number(__ENV.INITIAL_STOCK || 100);

const reserveSuccess = new Counter('blinkut_reserve_success');
const reserveConflict = new Counter('blinkut_reserve_409');
const reserveShed = new Counter('blinkut_reserve_429');
const checkoutSuccess = new Counter('blinkut_checkout_success');
const errorRate = new Rate('blinkut_http_errors');
const reserveLatency = new Trend('blinkut_reserve_latency_ms');

export const options = {
  scenarios: {
    flash_sale_spike: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '10s', target: 50 },
        { duration: '20s', target: 200 },
        { duration: '15s', target: 200 },
        { duration: '10s', target: 0 },
      ],
    },
  },
  thresholds: {
    http_req_duration: ['p(95)<500'],
    blinkut_http_errors: ['rate<0.02'],
  },
};

export function setup() {
  const res = http.post(
    `${BASE_URL}/api/eval/setup`,
    JSON.stringify({
      store_id: STORE_ID,
      product_id: PRODUCT_ID,
      stock: INITIAL_STOCK,
      users: 200,
    }),
    { headers: { 'Content-Type': 'application/json' } },
  );
  check(res, { 'eval setup ok': (r) => r.status === 200 });
  return { users: res.json('users') || [] };
}

export default function (data) {
  const users = data.users;
  if (!users || users.length === 0) {
    sleep(0.5);
    return;
  }
  const user = users[__VU % users.length];
  const authHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${user.token}`,
  };

  // Browse catalog read model (should stay fast during spikes)
  http.get(`${BASE_URL}/api/stores/${STORE_ID}/products`);

  // Attempt atomic reservation
  const rStart = Date.now();
  const reserveRes = http.post(
    `${BASE_URL}/api/cart/reserve`,
    JSON.stringify({ store_id: STORE_ID, product_id: PRODUCT_ID, qty: 1 }),
    { headers: authHeaders },
  );
  reserveLatency.add(Date.now() - rStart);

  if (reserveRes.status === 201) {
    reserveSuccess.add(1);
    const reservationId = reserveRes.json('reservation_id');
    const idemKey = `k6_${__VU}_${__ITER}_${reservationId}`;
    const checkoutRes = http.post(
      `${BASE_URL}/api/checkout`,
      JSON.stringify({ reservation_id: reservationId }),
      { headers: { ...authHeaders, 'Idempotency-Key': idemKey } },
    );
    if (checkoutRes.status === 201 || checkoutRes.status === 200) {
      checkoutSuccess.add(1);
      if (WEBHOOK_SECRET) {
        const orderId = checkoutRes.json('id');
        const payload = JSON.stringify({
          event_id: `evt_k6_${orderId}`,
          order_id: orderId,
          status: 'SUCCEEDED',
        });
        const ts = Math.floor(Date.now() / 1000);
        const sig = crypto.hmac('sha256', WEBHOOK_SECRET, `${ts}.${payload}`, 'hex');
        http.post(`${BASE_URL}/api/payments/webhook`, payload, {
          headers: {
            'Content-Type': 'application/json',
            'X-Signature': `t=${ts},v1=${sig}`,
          },
        });
      }
    } else {
      errorRate.add(1);
    }
  } else if (reserveRes.status === 409) {
    reserveConflict.add(1);
  } else if (reserveRes.status === 429) {
    reserveShed.add(1);
  } else {
    errorRate.add(1);
  }
  sleep(0.1);
}

export const openApiSpec = {
  openapi: '3.1.0',
  info: {
    title: 'Blinkut Flash Sale API',
    version: '1.0.0',
    description:
      'Distributed quick-commerce flash-sale API engineered for zero-oversell atomic reservations, idempotent checkout saga orchestration, signed payment webhooks, transactional outbox events, and AI Ops diagnostics.',
  },
  servers: [{ url: '/' }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description: 'Firebase ID token or EVAL_MODE test JWT',
      },
    },
    schemas: {
      ReserveRequest: {
        type: 'object',
        required: ['store_id', 'product_id', 'qty'],
        properties: {
          store_id: { type: 'string', example: 'store-1' },
          product_id: { type: 'string', example: 'product-1' },
          qty: { type: 'integer', minimum: 1, maximum: 100, example: 2 },
        },
      },
      ReserveResponse: {
        type: 'object',
        properties: {
          reservation_id: { type: 'string', example: 'res_...' },
          expires_at: { type: 'string', format: 'date-time' },
          qty: { type: 'integer' },
        },
      },
      CheckoutRequest: {
        type: 'object',
        required: ['reservation_id'],
        properties: {
          reservation_id: { type: 'string', example: 'res_...' },
        },
      },
      OrderResponse: {
        type: 'object',
        properties: {
          id: { type: 'string', example: 'ord_...' },
          status: {
            type: 'string',
            enum: ['PENDING', 'PAYMENT_PENDING', 'CONFIRMED', 'CANCELLED', 'RECONCILING'],
          },
          saga_state: { type: 'string' },
          total_amount_cents: { type: 'integer' },
          currency: { type: 'string' },
        },
      },
      PaymentWebhookPayload: {
        type: 'object',
        required: ['status'],
        properties: {
          event_id: { type: 'string' },
          order_id: { type: 'string' },
          reservation_id: { type: 'string' },
          provider_ref: { type: 'string' },
          status: { type: 'string', enum: ['SUCCEEDED', 'FAILED', 'AMBIGUOUS'] },
          failure_reason: { type: 'string' },
        },
      },
      EvalSetupRequest: {
        type: 'object',
        required: ['store_id', 'product_id', 'stock', 'users'],
        properties: {
          store_id: { type: 'string', example: 'store-1' },
          product_id: { type: 'string', example: 'product-1' },
          stock: { type: 'integer', minimum: 0, example: 100 },
          users: { type: 'integer', minimum: 1, maximum: 500, example: 10 },
        },
      },
    },
  },
  paths: {
    '/api/stores/{storeId}/products': {
      get: {
        summary: 'List products and read-model availability for a dark store',
        parameters: [
          { name: 'storeId', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'category', in: 'query', schema: { type: 'string' } },
          { name: 'q', in: 'query', schema: { type: 'string' } },
        ],
        responses: {
          '200': { description: 'Store product catalog with cache/source indicator' },
        },
      },
    },
    '/api/cart/reserve': {
      post: {
        summary: 'Atomically reserve inventory for a store-product pair',
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/ReserveRequest' } } },
        },
        responses: {
          '201': {
            description: 'Reservation created',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ReserveResponse' } } },
          },
          '401': { description: 'Missing or invalid bearer token' },
          '409': { description: 'Stock unavailable' },
          '429': { description: 'Traffic shed with Retry-After header' },
        },
      },
    },
    '/api/checkout': {
      post: {
        summary: 'Start idempotent checkout saga for an active reservation',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: true,
            schema: { type: 'string' },
          },
        ],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/CheckoutRequest' } } },
        },
        responses: {
          '201': {
            description: 'Order initiated',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/OrderResponse' } } },
          },
          '400': { description: 'Missing Idempotency-Key or invalid payload' },
          '409': { description: 'Idempotency-Key payload conflict or invalid reservation state' },
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        summary: 'Verify HMAC-SHA256 payment webhook and settle checkout saga idempotently',
        parameters: [
          {
            name: 'X-Signature',
            in: 'header',
            required: true,
            description: 't=<unix_seconds>,v1=<hex HMAC-SHA256(secret, t + "." + rawBody)>',
            schema: { type: 'string' },
          },
        ],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/PaymentWebhookPayload' } } },
        },
        responses: {
          '200': { description: 'Webhook processed or ignored idempotently' },
          '401': { description: 'Invalid signature or stale timestamp' },
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        summary: 'Fetch order status and saga details (owner or admin)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': { description: 'Order record with current status (CONFIRMED once paid & confirmed)' },
          '403': { description: 'Not authorized to access this order' },
          '404': { description: 'Order not found' },
        },
      },
    },
    '/api/eval/setup': {
      post: {
        summary: 'Evaluation setup endpoint (strictly disabled unless EVAL_MODE=true)',
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/EvalSetupRequest' } } },
        },
        responses: {
          '200': { description: 'Provisioned store inventory and test user JWTs' },
          '404': { description: 'Disabled when EVAL_MODE is not true' },
        },
      },
    },
  },
};

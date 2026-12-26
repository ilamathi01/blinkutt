export type AppRoute =
  | 'home'
  | 'catalog'
  | 'product'
  | 'waiting-room'
  | 'cart'
  | 'checkout'
  | 'order-confirmation'
  | 'orders'
  | 'admin'
  | 'ai-ops';

export interface AuthUser {
  id: string;
  uid: string;
  email: string;
  displayName: string;
  role: 'customer' | 'admin' | 'ops' | 'eval';
}

export interface StoreInfo {
  id: string;
  name: string;
  city: string;
  zone: string;
  status: string;
}

export interface CatalogProduct {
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
  source: string;
  staleWarning: boolean;
  projectedAt: string;
}

export interface ReservationItem {
  id: string;
  storeId: string;
  productId: string;
  qty: number;
  status: 'RESERVED' | 'CONFIRMED' | 'RELEASED' | 'EXPIRED';
  expiresAt: string;
  createdAt: string;
  productName: string;
  priceCents: number;
  currency: string;
  imageUrl: string;
  unitLabel: string;
}

export interface OrderSummary {
  id: string;
  userId: string;
  storeId: string;
  reservationId: string;
  status: 'PENDING' | 'PAYMENT_PENDING' | 'CONFIRMED' | 'CANCELLED' | 'RECONCILING';
  sagaState: string;
  totalAmountCents: number;
  currency: string;
  correlationId: string;
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OrderDetail {
  id: string;
  status: OrderSummary['status'];
  saga_state: string;
  store_id: string;
  reservation_id: string;
  total_amount_cents: number;
  currency: string;
  correlation_id: string;
  failure_reason: string | null;
  created_at: string;
  updated_at: string;
  items: Array<{
    id: string;
    productId: string;
    qty: number;
    unitPriceCents: number;
    name: string;
    imageUrl: string;
    unitLabel: string;
  }>;
  payment: {
    id: string;
    providerRef: string;
    status: string;
    webhookEventId: string | null;
    failureReason: string | null;
  } | null;
  notifications: Array<{
    id: string;
    channel: string;
    recipient: string;
    messageSummary: string;
    status: string;
    createdAt: string;
  }>;
}

export interface MetricsSnapshot {
  timestamp: string;
  red: {
    totalRequests: number;
    totalErrors: number;
    errorRatePct: number;
    p50Ms: number;
    p95Ms: number;
    p99Ms: number;
  };
  sagaDurationP95Ms: number;
  cacheHitRatePct: number;
  counters: Record<string, number>;
  gauges: Record<string, number>;
  byRoute: Array<{
    route: string;
    requests: number;
    errors: number;
    p50Ms: number;
    p95Ms: number;
    p99Ms: number;
  }>;
  timeSeries: Array<{
    minuteLabel: string;
    requests: number;
    errors: number;
    avgLatencyMs: number;
    checkoutErrors: number;
    reservations: number;
  }>;
}

export interface AiOpsReport {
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
  poweredBy: string;
}

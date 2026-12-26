import { useEffect, useState } from 'react';
import { CheckCircle2, Clock, Trash2, XCircle } from 'lucide-react';
import type { OrderDetail, ReservationItem } from '../types.ts';
import { formatINR, generateIdempotencyKey } from '../lib/api.ts';
import { authFetch } from '../lib/firebase.ts';

interface CartCheckoutViewProps {
  mode: 'cart' | 'checkout' | 'order-confirmation';
  reservations: ReservationItem[];
  selectedReservationId: string | null;
  activeOrderId: string | null;
  isAuthenticated: boolean;
  onSignIn: () => void;
  onSelectReservation: (id: string) => void;
  onOrderCreated: (orderId: string) => void;
  onRefreshReservations: () => void;
  onNavigateOrders: () => void;
  onNavigateCatalog: () => void;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
}

function formatTtl(expiresAt: string, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((new Date(expiresAt).getTime() - nowMs) / 1000));
  const m = String(Math.floor(diffSec / 60)).padStart(2, '0');
  const s = String(diffSec % 60).padStart(2, '0');
  return `${m}:${s}`;
}

export function CartCheckoutView({
  mode,
  reservations,
  selectedReservationId,
  activeOrderId,
  isAuthenticated,
  onSignIn,
  onSelectReservation,
  onOrderCreated,
  onRefreshReservations,
  onNavigateOrders,
  onNavigateCatalog,
  onNotify,
}: CartCheckoutViewProps) {
  const [nowMs, setNowMs] = useState(Date.now());
  const [idempotencyKey, setIdempotencyKey] = useState(() => generateIdempotencyKey('chk'));
  const [checkingOut, setCheckingOut] = useState(false);
  const [orderDetail, setOrderDetail] = useState<OrderDetail | null>(null);
  const [settling, setSettling] = useState(false);

  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    if (mode !== 'order-confirmation' || !activeOrderId || !isAuthenticated) return;
    const loadOrder = async () => {
      const res = await authFetch(`/api/orders/${encodeURIComponent(activeOrderId)}`);
      if (res.ok) setOrderDetail(await res.json());
    };
    void loadOrder();
    const id = setInterval(() => void loadOrder(), 2500);
    return () => clearInterval(id);
  }, [mode, activeOrderId, isAuthenticated]);

  const activeReservations = reservations.filter((r) => r.status === 'RESERVED');
  const checkoutReservation =
    activeReservations.find((r) => r.id === selectedReservationId) ?? activeReservations[0] ?? null;

  const handleRelease = async (id: string) => {
    const res = await authFetch(`/api/reservations/${encodeURIComponent(id)}/release`, {
      method: 'POST',
    });
    if (res.ok) {
      onNotify('Reservation released back to available stock.', 'success');
      onRefreshReservations();
    } else {
      const err = await res.json().catch(() => ({ error: 'Release failed' }));
      onNotify(err.error || 'Release failed', 'error');
    }
  };

  const handleCheckout = async () => {
    if (!checkoutReservation) return;
    setCheckingOut(true);
    try {
      const res = await authFetch('/api/checkout', {
        method: 'POST',
        headers: { 'Idempotency-Key': idempotencyKey },
        body: JSON.stringify({ reservation_id: checkoutReservation.id }),
      });
      const json = await res.json();
      if (!res.ok) {
        onNotify(json.error || 'Checkout failed', 'error');
        return;
      }
      onNotify(
        json.replayed
          ? `Idempotent replay returned existing order ${json.id}.`
          : `Order ${json.id} initiated. Complete payment webhook to confirm.`,
        'success',
      );
      onOrderCreated(json.id);
      onRefreshReservations();
    } finally {
      setCheckingOut(false);
    }
  };

  const handleSimulateWebhook = async (outcome: 'SUCCEEDED' | 'FAILED', delayMs = 0) => {
    if (!activeOrderId) return;
    setSettling(true);
    try {
      const res = await authFetch('/api/payments/simulate-webhook', {
        method: 'POST',
        body: JSON.stringify({ order_id: activeOrderId, outcome, delay_ms: delayMs }),
      });
      if (res.ok) {
        onNotify(
          delayMs > 0
            ? `Signed ${outcome} webhook scheduled (${delayMs}ms delay).`
            : `Signed ${outcome} payment webhook processed.`,
          outcome === 'SUCCEEDED' ? 'success' : 'error',
        );
        const ordRes = await authFetch(`/api/orders/${encodeURIComponent(activeOrderId)}`);
        if (ordRes.ok) setOrderDetail(await ordRes.json());
      }
    } finally {
      setSettling(false);
    }
  };

  if (!isAuthenticated) {
    return (
      <div className="max-w-[760px] mx-auto px-6 py-16 text-center space-y-5">
        <h1 className="font-display text-3xl font-bold text-slate-900">Sign in to manage reservations</h1>
        <p className="text-sm text-slate-600">
          Reservations and checkout sagas are scoped to your authenticated account for secure order
          access and idempotency tracking.
        </p>
        <button
          type="button"
          onClick={onSignIn}
          className="px-6 py-3 text-sm font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg transition-colors cursor-pointer"
        >
          Sign in with Google
        </button>
      </div>
    );
  }

  if (mode === 'order-confirmation' && orderDetail) {
    const isConfirmed = orderDetail.status === 'CONFIRMED';
    const isCancelled = orderDetail.status === 'CANCELLED';

    return (
      <div className="max-w-[820px] mx-auto px-6 lg:px-8 py-12 space-y-8">
        <div className="bg-white border border-slate-200 rounded-2xl p-8 space-y-6">
          <div className="flex items-start gap-4">
            {isConfirmed ? (
              <CheckCircle2 className="w-8 h-8 text-emerald-700 shrink-0" />
            ) : isCancelled ? (
              <XCircle className="w-8 h-8 text-red-700 shrink-0" />
            ) : (
              <Clock className="w-8 h-8 text-amber-600 shrink-0" />
            )}
            <div className="space-y-1">
              <p className="text-xs font-medium text-slate-500">
                Order ID <span className="font-mono text-slate-800">{orderDetail.id}</span>
              </p>
              <h1 className="font-display text-2xl sm:text-3xl font-bold text-slate-900">
                {isConfirmed
                  ? 'Order confirmed'
                  : isCancelled
                    ? 'Order cancelled and stock released'
                    : 'Awaiting signed payment webhook'}
              </h1>
              <p className="text-sm text-slate-600">
                Status: <span className="font-mono font-medium">{orderDetail.status}</span>
                <span className="mx-2 text-slate-300">·</span>
                Saga: <span className="font-mono">{orderDetail.saga_state}</span>
              </p>
            </div>
          </div>

          {!isConfirmed && !isCancelled && (
            <div className="border-t border-b border-slate-100 py-5 space-y-3">
              <p className="text-sm font-medium text-slate-900">
                Settle payment via HMAC-SHA256 webhook
              </p>
              <p className="text-xs text-slate-500">
                Each button signs the raw JSON body with X-Signature and runs the idempotent webhook
                processor.
              </p>
              <div className="flex flex-wrap gap-3 pt-1">
                <button
                  type="button"
                  disabled={settling}
                  onClick={() => handleSimulateWebhook('SUCCEEDED', 0)}
                  className="px-4 py-2 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg cursor-pointer"
                >
                  Confirm Payment (Succeeded)
                </button>
                <button
                  type="button"
                  disabled={settling}
                  onClick={() => handleSimulateWebhook('SUCCEEDED', 2000)}
                  className="px-4 py-2 text-xs font-semibold text-slate-900 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
                >
                  Delayed Webhook (2s)
                </button>
                <button
                  type="button"
                  disabled={settling}
                  onClick={() => handleSimulateWebhook('FAILED', 0)}
                  className="px-4 py-2 text-xs font-semibold text-red-700 bg-white border border-red-200 hover:bg-red-50 rounded-lg cursor-pointer"
                >
                  Simulate Decline (Release Stock)
                </button>
              </div>
            </div>
          )}

          <div className="space-y-3">
            {orderDetail.items.map((item) => (
              <div key={item.id} className="flex items-center justify-between text-sm">
                <div>
                  <span className="font-medium text-slate-900">{item.name}</span>
                  <span className="text-slate-500">
                    {' '}
                    × {item.qty} ({item.unitLabel})
                  </span>
                </div>
                <span className="font-mono tabular-nums text-slate-900">
                  {formatINR(item.unitPriceCents * item.qty)}
                </span>
              </div>
            ))}
            <div className="flex items-center justify-between pt-3 border-t border-slate-100 text-base font-semibold">
              <span>Total</span>
              <span className="font-mono tabular-nums">
                {formatINR(orderDetail.total_amount_cents)}
              </span>
            </div>
          </div>

          <div className="flex flex-wrap gap-3 pt-2">
            <button
              type="button"
              onClick={onNavigateOrders}
              className="px-5 py-2.5 text-sm font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg cursor-pointer"
            >
              Track Order
            </button>
            <button
              type="button"
              onClick={onNavigateCatalog}
              className="px-5 py-2.5 text-sm font-semibold text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
            >
              Continue Shopping
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (mode === 'checkout') {
    return (
      <div className="max-w-[820px] mx-auto px-6 lg:px-8 py-12 space-y-8">
        <div>
          <h1 className="font-display text-3xl font-bold text-slate-900">Idempotent Checkout</h1>
          <p className="text-sm text-slate-600 mt-1">
            Initiates the orchestrated payment saga while guarding against duplicate submissions.
          </p>
        </div>

        {!checkoutReservation ? (
          <div className="bg-white border border-slate-200 rounded-2xl p-10 text-center space-y-4">
            <p className="text-slate-600">No active reservation selected for checkout.</p>
            <button
              type="button"
              onClick={onNavigateCatalog}
              className="px-5 py-2.5 text-sm font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg cursor-pointer"
            >
              Browse Products
            </button>
          </div>
        ) : (
          <div className="bg-white border border-slate-200 rounded-2xl p-8 space-y-6">
            <div className="flex items-center justify-between border-b border-slate-100 pb-5">
              <div>
                <p className="text-xs text-slate-500">Reservation {checkoutReservation.id}</p>
                <h2 className="font-display text-xl font-semibold text-slate-900 mt-0.5">
                  {checkoutReservation.productName} × {checkoutReservation.qty}
                </h2>
                <p className="text-xs text-slate-500 mt-1">
                  Dark store: {checkoutReservation.storeId}
                </p>
              </div>
              <div className="text-right">
                <p className="font-mono text-xl font-semibold text-slate-900 tabular-nums">
                  {formatINR(checkoutReservation.priceCents * checkoutReservation.qty)}
                </p>
                <p className="font-mono text-xs text-amber-700 tabular-nums mt-1">
                  Hold expires in {formatTtl(checkoutReservation.expiresAt, nowMs)}
                </p>
              </div>
            </div>

            <div className="space-y-2">
              <label
                htmlFor="idempotency-key"
                className="block text-xs font-medium text-slate-700"
              >
                Idempotency-Key Header
              </label>
              <div className="flex gap-2">
                <input
                  id="idempotency-key"
                  type="text"
                  value={idempotencyKey}
                  onChange={(e) => setIdempotencyKey(e.target.value)}
                  className="flex-1 px-3 py-2 font-mono text-xs bg-slate-50 border border-slate-200 rounded-lg text-slate-900"
                />
                <button
                  type="button"
                  onClick={() => setIdempotencyKey(generateIdempotencyKey('chk'))}
                  className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
                >
                  New Key
                </button>
              </div>
              <p className="text-xs text-slate-500">
                Retrying checkout with the same key returns the existing order safely without double
                charging.
              </p>
            </div>

            <button
              type="button"
              disabled={checkingOut}
              onClick={handleCheckout}
              className="w-full py-3 text-sm font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg transition-colors cursor-pointer"
            >
              {checkingOut ? 'Initiating checkout saga...' : 'Start Checkout Saga'}
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="max-w-[960px] mx-auto px-6 lg:px-8 py-12 space-y-8">
      <div className="flex items-end justify-between gap-4 border-b border-slate-200 pb-5">
        <div>
          <h1 className="font-display text-3xl font-bold text-slate-900">Active Reservations</h1>
          <p className="text-sm text-slate-600 mt-1">
            Each item is atomically held in PostgreSQL until confirmed or TTL expires.
          </p>
        </div>
        <button
          type="button"
          onClick={onNavigateCatalog}
          className="text-sm font-medium text-emerald-700 hover:underline whitespace-nowrap cursor-pointer"
        >
          Add more items
        </button>
      </div>

      {activeReservations.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-2xl p-12 text-center space-y-4">
          <p className="font-display text-lg font-semibold text-slate-900">Your cart is empty</p>
          <p className="text-sm text-slate-500">
            Reserve a flash-sale product from the storefront to start your 5-minute hold.
          </p>
          <button
            type="button"
            onClick={onNavigateCatalog}
            className="px-6 py-2.5 text-sm font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg cursor-pointer"
          >
            Browse Flash Drop
          </button>
        </div>
      ) : (
        <div className="divide-y divide-slate-200 bg-white border border-slate-200 rounded-2xl overflow-hidden">
          {activeReservations.map((r) => (
            <div
              key={r.id}
              className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-6"
            >
              <div className="flex items-center gap-4">
                <img
                  src={r.imageUrl}
                  alt={r.productName}
                  referrerPolicy="no-referrer"
                  className="w-16 h-16 rounded-lg object-cover bg-slate-100 border border-slate-200 shrink-0"
                />
                <div className="space-y-1">
                  <h3 className="font-display text-base font-semibold text-slate-900">
                    {r.productName}
                  </h3>
                  <p className="text-xs text-slate-500">
                    {r.storeId}
                    <span className="mx-1.5">·</span>
                    Qty {r.qty}
                    <span className="mx-1.5">·</span>
                    <span className="font-mono text-amber-700 tabular-nums">
                      TTL {formatTtl(r.expiresAt, nowMs)}
                    </span>
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-4 sm:shrink-0">
                <span className="font-mono text-base font-semibold text-slate-900 tabular-nums">
                  {formatINR(r.priceCents * r.qty)}
                </span>
                <button
                  type="button"
                  onClick={() => handleRelease(r.id)}
                  aria-label="Release reservation"
                  className="p-2 text-slate-500 hover:text-red-700 rounded-lg border border-slate-200 cursor-pointer"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => onSelectReservation(r.id)}
                  className="px-4 py-2 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg whitespace-nowrap cursor-pointer"
                >
                  Checkout
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

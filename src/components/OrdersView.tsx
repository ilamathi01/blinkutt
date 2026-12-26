import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { OrderDetail, OrderSummary } from '../types.ts';
import { formatINR, formatShortTime } from '../lib/api.ts';
import { authFetch } from '../lib/firebase.ts';

interface OrdersViewProps {
  isAuthenticated: boolean;
  onSignIn: () => void;
  onOpenOrderConfirmation: (orderId: string) => void;
}

export function OrdersView({ isAuthenticated, onSignIn, onOpenOrderConfirmation }: OrdersViewProps) {
  const [orders, setOrders] = useState<OrderSummary[]>([]);
  const [selected, setSelected] = useState<OrderDetail | null>(null);
  const [loading, setLoading] = useState(false);

  const loadOrders = async () => {
    if (!isAuthenticated) return;
    setLoading(true);
    try {
      const res = await authFetch('/api/orders');
      if (res.ok) {
        const json = await res.json();
        const rows: OrderSummary[] = json.orders ?? [];
        setOrders(rows);
        if (rows[0] && !selected) {
          void selectOrder(rows[0].id);
        }
      }
    } finally {
      setLoading(false);
    }
  };

  const selectOrder = async (orderId: string) => {
    const res = await authFetch(`/api/orders/${encodeURIComponent(orderId)}`);
    if (res.ok) setSelected(await res.json());
  };

  useEffect(() => {
    void loadOrders();
  }, [isAuthenticated]);

  if (!isAuthenticated) {
    return (
      <div className="max-w-[760px] mx-auto px-6 py-16 text-center space-y-5">
        <h1 className="font-display text-3xl font-bold text-slate-900">Order Tracking</h1>
        <p className="text-sm text-slate-600">
          Sign in to inspect your order history, saga progression, and notification delivery logs.
        </p>
        <button
          type="button"
          onClick={onSignIn}
          className="px-6 py-3 text-sm font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg cursor-pointer"
        >
          Sign in with Google
        </button>
      </div>
    );
  }

  return (
    <div className="max-w-[1200px] mx-auto px-6 lg:px-8 py-10 space-y-8">
      <div className="flex items-end justify-between border-b border-slate-200 pb-5">
        <div>
          <h1 className="font-display text-3xl font-bold text-slate-900">Orders & Tracking</h1>
          <p className="text-sm text-slate-500 mt-1">
            Live order state backed by checkout saga transactions and notification worker logs.
          </p>
        </div>
        <button
          type="button"
          onClick={loadOrders}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
        <div className="lg:col-span-5 bg-white border border-slate-200 rounded-2xl divide-y divide-slate-100 overflow-hidden">
          {orders.length === 0 ? (
            <div className="p-8 text-sm text-slate-500 text-center">No orders placed yet.</div>
          ) : (
            orders.map((ord) => (
              <button
                key={ord.id}
                type="button"
                onClick={() => selectOrder(ord.id)}
                className={`w-full text-left p-5 hover:bg-slate-50 transition-colors cursor-pointer ${
                  selected?.id === ord.id ? 'bg-slate-50' : ''
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-xs text-slate-700 truncate">{ord.id}</span>
                  <span
                    className={`text-xs font-semibold ${
                      ord.status === 'CONFIRMED'
                        ? 'text-emerald-700'
                        : ord.status === 'CANCELLED'
                          ? 'text-red-700'
                          : 'text-amber-700'
                    }`}
                  >
                    {ord.status}
                  </span>
                </div>
                <div className="flex items-center justify-between mt-2 text-xs text-slate-500">
                  <span>{ord.storeId}</span>
                  <span className="font-mono text-slate-900 font-medium tabular-nums">
                    {formatINR(ord.totalAmountCents)}
                  </span>
                </div>
              </button>
            ))
          )}
        </div>

        <div className="lg:col-span-7">
          {!selected ? (
            <div className="bg-white border border-slate-200 rounded-2xl p-10 text-center text-sm text-slate-500">
              Select an order to inspect saga details, payment reference, and notifications.
            </div>
          ) : (
            <div className="bg-white border border-slate-200 rounded-2xl p-7 space-y-6">
              <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-100 pb-5">
                <div>
                  <p className="text-xs text-slate-500">Order Reference</p>
                  <h2 className="font-mono text-base font-semibold text-slate-900 mt-0.5 break-all">
                    {selected.id}
                  </h2>
                  <p className="text-xs text-slate-500 mt-1">
                    Correlation: <span className="font-mono">{selected.correlation_id}</span>
                  </p>
                </div>
                <div className="text-right">
                  <p
                    className={`text-sm font-semibold ${
                      selected.status === 'CONFIRMED'
                        ? 'text-emerald-700'
                        : selected.status === 'CANCELLED'
                          ? 'text-red-700'
                          : 'text-amber-700'
                    }`}
                  >
                    {selected.status}
                  </p>
                  <p className="font-mono text-xs text-slate-500 mt-0.5">{selected.saga_state}</p>
                </div>
              </div>

              {selected.status === 'PAYMENT_PENDING' && (
                <button
                  type="button"
                  onClick={() => onOpenOrderConfirmation(selected.id)}
                  className="px-4 py-2 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg cursor-pointer"
                >
                  Open Payment Settlement
                </button>
              )}

              <div className="space-y-2">
                <h3 className="text-xs font-semibold text-slate-500">Order Items</h3>
                {selected.items.map((item) => (
                  <div key={item.id} className="flex items-center justify-between text-sm py-1">
                    <span>
                      {item.name} × {item.qty}
                    </span>
                    <span className="font-mono tabular-nums">
                      {formatINR(item.unitPriceCents * item.qty)}
                    </span>
                  </div>
                ))}
              </div>

              {selected.payment && (
                <div className="space-y-1 border-t border-slate-100 pt-4 text-xs text-slate-600">
                  <h3 className="font-semibold text-slate-500 mb-2">Payment Record</h3>
                  <p>
                    Provider Ref: <span className="font-mono text-slate-900">{selected.payment.providerRef}</span>
                  </p>
                  <p>
                    Status: <span className="font-mono text-slate-900">{selected.payment.status}</span>
                  </p>
                </div>
              )}

              <div className="space-y-2 border-t border-slate-100 pt-4">
                <h3 className="text-xs font-semibold text-slate-500">Notification Deliveries</h3>
                {selected.notifications.length === 0 ? (
                  <p className="text-xs text-slate-500">No notifications emitted yet.</p>
                ) : (
                  <div className="divide-y divide-slate-100">
                    {selected.notifications.map((n) => (
                      <div key={n.id} className="py-2 text-xs flex items-start justify-between gap-4">
                        <div>
                          <span className="font-semibold text-slate-800">{n.channel}</span>
                          <span className="mx-1.5 text-slate-300">·</span>
                          <span className="text-slate-600">{n.messageSummary}</span>
                        </div>
                        <span className="font-mono text-slate-500 shrink-0 tabular-nums">
                          {formatShortTime(n.createdAt)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

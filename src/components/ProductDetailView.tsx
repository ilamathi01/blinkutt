import { useEffect, useState } from 'react';
import { ArrowLeft, ArrowUpRight, MapPin, Minus, Package, Plus, ShieldCheck } from 'lucide-react';
import type { CatalogProduct } from '../types.ts';
import { formatINR, safeDiscountPct } from '../lib/api.ts';

interface ProductDetailViewProps {
  storeId: string;
  productId: string;
  onBack: () => void;
  onSwitchStore: (storeId: string) => void;
  onReserve: (storeId: string, productId: string, qty: number) => Promise<void>;
}

interface DetailPayload {
  product: {
    id: string;
    sku: string;
    name: string;
    description: string;
    category: string;
    unitLabel: string;
    priceCents: number;
    mrpCents: number;
    imageUrl: string;
    maxQtyPerUser: number;
  };
  inventory: {
    storeId: string;
    productId: string;
    initialStock: number;
    availableStock: number;
    reservedStock: number;
    confirmedStock: number;
    version: number;
  };
}

interface AlternativeStore {
  storeId: string;
  storeName: string;
  city: string;
  zone: string;
  availableStock: number;
  reservedStock: number;
  version: number;
  proximityLabel: string;
  estimatedDispatchMin: number;
}

export function ProductDetailView({
  storeId,
  productId,
  onBack,
  onSwitchStore,
  onReserve,
}: ProductDetailViewProps) {
  const [data, setData] = useState<DetailPayload | null>(null);
  const [alternatives, setAlternatives] = useState<AlternativeStore[]>([]);
  const [loading, setLoading] = useState(true);
  const [qty, setQty] = useState(1);
  const [submitting, setSubmitting] = useState(false);
  const [imgError, setImgError] = useState(false);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setQty(1);
    Promise.all([
      fetch(`/api/stores/${encodeURIComponent(storeId)}/products/${encodeURIComponent(productId)}`).then(
        (r) => (r.ok ? r.json() : Promise.reject(new Error('Product not found'))),
      ),
      fetch(
        `/api/stores/${encodeURIComponent(storeId)}/products/${encodeURIComponent(productId)}/alternatives?qty=1`,
      )
        .then((r) => (r.ok ? r.json() : { alternatives: [] }))
        .catch(() => ({ alternatives: [] })),
    ])
      .then(([detail, altJson]: [DetailPayload, { alternatives?: AlternativeStore[] }]) => {
        if (!active) return;
        setData(detail);
        setAlternatives(altJson.alternatives ?? []);
      })
      .catch(() => {
        if (active) setData(null);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [storeId, productId]);

  const handleReserve = async (targetStoreId = storeId, targetQty = qty) => {
    if (!data) return;
    setSubmitting(true);
    try {
      await onReserve(targetStoreId, productId, targetQty);
      const res = await fetch(
        `/api/stores/${encodeURIComponent(storeId)}/products/${encodeURIComponent(productId)}`,
      );
      if (res.ok) setData(await res.json());
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) {
    return (
      <div className="max-w-[1200px] mx-auto px-6 lg:px-8 py-12">
        <div className="h-[460px] bg-slate-200/70 rounded-2xl animate-pulse" />
      </div>
    );
  }

  if (!data) {
    return (
      <div className="max-w-[1200px] mx-auto px-6 lg:px-8 py-14 space-y-4">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-[#0b1220] cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" />
          Back to catalog
        </button>
        <p className="text-slate-600">Product details could not be loaded for {storeId}.</p>
      </div>
    );
  }

  const discount = safeDiscountPct(data.product.priceCents, data.product.mrpCents);
  const maxAllowed = Math.min(
    data.product.maxQtyPerUser || 5,
    Math.max(0, data.inventory.availableStock),
  );
  const outOfStock = data.inventory.availableStock <= 0;
  const totalLedger = Math.max(
    1,
    data.inventory.availableStock + data.inventory.reservedStock + data.inventory.confirmedStock,
  );
  const availPct = Math.round((data.inventory.availableStock / totalLedger) * 100);
  const resPct = Math.round((data.inventory.reservedStock / totalLedger) * 100);
  const confPct = Math.max(0, 100 - availPct - resPct);

  return (
    <div className="max-w-[1200px] mx-auto px-6 lg:px-8 py-10 lg:py-12 space-y-12">
      <button
        type="button"
        onClick={onBack}
        className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-[#0b1220] cursor-pointer"
      >
        <ArrowLeft className="w-4 h-4" />
        Back to {storeId} catalog
      </button>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-10 lg:gap-12 items-start">
        <div className="lg:col-span-7 bg-[#eef0f3] surface-hairline rounded-2xl overflow-hidden aspect-[4/3]">
          {!imgError ? (
            <img
              src={data.product.imageUrl}
              alt={data.product.name}
              referrerPolicy="no-referrer"
              onError={() => setImgError(true)}
              className="w-full h-full object-cover"
            />
          ) : (
            <div className="w-full h-full flex items-center justify-center text-slate-400">
              <Package className="w-12 h-12" />
            </div>
          )}
        </div>

        <div className="lg:col-span-5 lg:sticky lg:top-24 bg-white surface-hairline rounded-2xl p-6 sm:p-8 space-y-6">
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
              <span>{data.product.category}</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono">{data.product.sku}</span>
              <span aria-hidden="true">·</span>
              <span>{data.product.unitLabel}</span>
            </div>
            <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-[-0.025em] text-[#0b1220] leading-[1.12] text-balance">
              {data.product.name}
            </h1>
            <p className="text-sm text-slate-600 leading-relaxed pt-1">{data.product.description}</p>
          </div>

          <div className="flex items-baseline gap-3 border-t border-b divider-hairline py-4">
            <span className="font-mono text-3xl font-semibold text-[#0b1220] tabular-nums">
              {formatINR(data.product.priceCents)}
            </span>
            {data.product.mrpCents > data.product.priceCents && (
              <span className="font-mono text-base text-slate-400 line-through tabular-nums">
                {formatINR(data.product.mrpCents)}
              </span>
            )}
            {discount > 0 && (
              <span className="text-sm font-medium text-emerald-800">{discount}% off</span>
            )}
          </div>

          <div className="space-y-3">
            <div className="h-2 w-full rounded-full overflow-hidden bg-slate-100 flex">
              {data.inventory.availableStock > 0 && (
                <div
                  className="bg-emerald-700 h-full transition-opacity"
                  style={{ width: `${availPct}%` }}
                />
              )}
              {data.inventory.reservedStock > 0 && (
                <div
                  className="bg-amber-500 h-full transition-opacity"
                  style={{ width: `${resPct}%` }}
                />
              )}
              {data.inventory.confirmedStock > 0 && (
                <div
                  className="bg-[#0b1220] h-full transition-opacity"
                  style={{ width: `${confPct}%` }}
                />
              )}
            </div>
            <div className="grid grid-cols-3 gap-3 text-left">
              <div>
                <p className="text-xs text-slate-500">Available</p>
                <p className="font-mono text-lg font-semibold text-emerald-800 tabular-nums mt-0.5">
                  {data.inventory.availableStock}
                </p>
              </div>
              <div>
                <p className="text-xs text-slate-500">Reserved</p>
                <p className="font-mono text-lg font-semibold text-amber-700 tabular-nums mt-0.5">
                  {data.inventory.reservedStock}
                </p>
              </div>
              <div>
                <p className="text-xs text-slate-500">Confirmed</p>
                <p className="font-mono text-lg font-semibold text-[#0b1220] tabular-nums mt-0.5">
                  {data.inventory.confirmedStock}
                </p>
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between gap-3 pt-1">
            <div className="inline-flex items-center surface-hairline rounded-xl bg-slate-50">
              <button
                type="button"
                aria-label="Decrease quantity"
                disabled={qty <= 1 || outOfStock}
                onClick={() => setQty((q) => Math.max(1, q - 1))}
                className="p-3 text-slate-700 disabled:text-slate-300 cursor-pointer disabled:cursor-not-allowed"
              >
                <Minus className="w-4 h-4" />
              </button>
              <span className="w-10 text-center font-mono text-sm font-semibold tabular-nums">
                {outOfStock ? 0 : qty}
              </span>
              <button
                type="button"
                aria-label="Increase quantity"
                disabled={qty >= maxAllowed || outOfStock}
                onClick={() => setQty((q) => Math.min(maxAllowed, q + 1))}
                className="p-3 text-slate-700 disabled:text-slate-300 cursor-pointer disabled:cursor-not-allowed"
              >
                <Plus className="w-4 h-4" />
              </button>
            </div>

            <button
              type="button"
              disabled={outOfStock || submitting}
              onClick={() => void handleReserve()}
              className="flex-1 px-6 py-3 text-sm font-semibold text-white bg-emerald-800 hover:bg-emerald-900 disabled:bg-slate-200 disabled:text-slate-500 rounded-xl transition-colors cursor-pointer disabled:cursor-not-allowed"
            >
              {submitting
                ? 'Reserving atomically...'
                : outOfStock
                  ? 'Sold out at this store'
                  : `Reserve ${qty} unit${qty > 1 ? 's' : ''}`}
            </button>
          </div>

          <div className="flex items-start gap-2.5 text-xs text-slate-500 pt-1">
            <ShieldCheck className="w-4 h-4 text-emerald-800 shrink-0 mt-0.5" />
            <span>
              Authoritative PostgreSQL row read (version {data.inventory.version}). Inventory is
              held exclusively for 5 minutes while checkout settles.
            </span>
          </div>
        </div>
      </div>

      {alternatives.length > 0 && (
        <section className="border-t divider-hairline pt-10 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-2">
            <div>
              <p className="text-xs font-medium text-slate-500">Intelligent Network Routing</p>
              <h2 className="font-display text-xl sm:text-2xl font-bold text-[#0b1220] tracking-[-0.02em]">
                {outOfStock
                  ? `Available right now at ${alternatives.length} nearby dark stores`
                  : 'Backup fulfillment stores with verified stock'}
              </h2>
            </div>
            <span className="text-xs text-slate-500">Ranked by city, zone & live availability</span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {alternatives.map((alt) => (
              <div
                key={alt.storeId}
                className="bg-white surface-hairline rounded-xl p-5 flex flex-col justify-between gap-4 hover:shadow-[0_8px_24px_-16px_rgba(11,18,32,0.16)] transition-shadow"
              >
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2 text-xs text-slate-500">
                    <span className="inline-flex items-center gap-1 font-medium text-slate-700">
                      <MapPin className="w-3.5 h-3.5 text-emerald-800" />
                      {alt.proximityLabel}
                    </span>
                    <span className="font-mono tabular-nums">~{alt.estimatedDispatchMin} min</span>
                  </div>
                  <h3 className="font-display text-base font-semibold text-[#0b1220] truncate">
                    {alt.storeName}
                  </h3>
                  <p className="text-xs text-slate-500">
                    {alt.storeId} · {alt.city}, {alt.zone}
                  </p>
                </div>

                <div className="flex items-center justify-between gap-3 pt-3 border-t divider-hairline">
                  <span className="font-mono text-xs font-semibold text-emerald-800 tabular-nums">
                    {alt.availableStock} in stock
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => onSwitchStore(alt.storeId)}
                      className="text-xs font-medium text-slate-600 hover:text-[#0b1220] cursor-pointer"
                    >
                      Switch
                    </button>
                    <button
                      type="button"
                      disabled={submitting}
                      onClick={() => void handleReserve(alt.storeId, 1)}
                      className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-white bg-[#0b1220] hover:bg-emerald-800 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                    >
                      Reserve
                      <ArrowUpRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

export type { CatalogProduct };

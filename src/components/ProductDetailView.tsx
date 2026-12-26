import { useEffect, useState } from 'react';
import { ArrowLeft, Minus, Package, Plus, ShieldCheck } from 'lucide-react';
import type { CatalogProduct } from '../types.ts';
import { formatINR, safeDiscountPct } from '../lib/api.ts';

interface ProductDetailViewProps {
  storeId: string;
  productId: string;
  onBack: () => void;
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

export function ProductDetailView({ storeId, productId, onBack, onReserve }: ProductDetailViewProps) {
  const [data, setData] = useState<DetailPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [qty, setQty] = useState(1);
  const [submitting, setSubmitting] = useState(false);
  const [imgError, setImgError] = useState(false);

  useEffect(() => {
    let active = true;
    setLoading(true);
    fetch(`/api/stores/${encodeURIComponent(storeId)}/products/${encodeURIComponent(productId)}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error('Product not found'))))
      .then((json: DetailPayload) => {
        if (active) setData(json);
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

  const handleReserve = async () => {
    if (!data) return;
    setSubmitting(true);
    try {
      await onReserve(storeId, productId, qty);
      // Re-fetch authoritative inventory after reserve attempt
      const res = await fetch(`/api/stores/${encodeURIComponent(storeId)}/products/${encodeURIComponent(productId)}`);
      if (res.ok) setData(await res.json());
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) {
    return (
      <div className="max-w-[1160px] mx-auto px-6 py-10">
        <div className="h-96 bg-slate-200 rounded-2xl animate-pulse" />
      </div>
    );
  }

  if (!data) {
    return (
      <div className="max-w-[1160px] mx-auto px-6 py-12 space-y-4">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-slate-900 cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" />
          Back to catalog
        </button>
        <p className="text-slate-600">Product details could not be loaded for {storeId}.</p>
      </div>
    );
  }

  const discount = safeDiscountPct(data.product.priceCents, data.product.mrpCents);
  const maxAllowed = Math.min(data.product.maxQtyPerUser || 5, Math.max(0, data.inventory.availableStock));
  const outOfStock = data.inventory.availableStock <= 0;

  return (
    <div className="max-w-[1160px] mx-auto px-6 lg:px-8 py-10 space-y-8">
      <button
        type="button"
        onClick={onBack}
        className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-slate-900 cursor-pointer"
      >
        <ArrowLeft className="w-4 h-4" />
        Back to {storeId} catalog
      </button>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-10 items-start">
        <div className="lg:col-span-7 bg-slate-100 border border-slate-200 rounded-2xl overflow-hidden aspect-[4/3]">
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

        <div className="lg:col-span-5 lg:sticky lg:top-24 bg-white border border-slate-200 rounded-2xl p-6 sm:p-8 space-y-6">
          <div className="space-y-2">
            <div className="flex items-center gap-2 text-xs text-slate-500">
              <span>{data.product.category}</span>
              <span aria-hidden="true">·</span>
              <span>{data.product.sku}</span>
              <span aria-hidden="true">·</span>
              <span>{data.product.unitLabel}</span>
            </div>
            <h1 className="font-display text-2xl sm:text-3xl font-bold text-slate-900 leading-tight">
              {data.product.name}
            </h1>
            <p className="text-sm text-slate-600 leading-relaxed pt-1">{data.product.description}</p>
          </div>

          <div className="flex items-baseline gap-3 border-t border-b border-slate-100 py-4">
            <span className="font-mono text-3xl font-semibold text-slate-900 tabular-nums">
              {formatINR(data.product.priceCents)}
            </span>
            {data.product.mrpCents > data.product.priceCents && (
              <span className="font-mono text-base text-slate-400 line-through tabular-nums">
                {formatINR(data.product.mrpCents)}
              </span>
            )}
            {discount > 0 && (
              <span className="text-sm font-medium text-emerald-700">{discount}% off</span>
            )}
          </div>

          <div className="grid grid-cols-3 gap-4 text-center">
            <div className="py-2">
              <p className="text-xs text-slate-500">Available</p>
              <p className="font-mono text-lg font-semibold text-slate-900 tabular-nums mt-0.5">
                {data.inventory.availableStock}
              </p>
            </div>
            <div className="py-2 border-l border-r border-slate-100">
              <p className="text-xs text-slate-500">Reserved</p>
              <p className="font-mono text-lg font-semibold text-amber-700 tabular-nums mt-0.5">
                {data.inventory.reservedStock}
              </p>
            </div>
            <div className="py-2">
              <p className="text-xs text-slate-500">Confirmed</p>
              <p className="font-mono text-lg font-semibold text-emerald-700 tabular-nums mt-0.5">
                {data.inventory.confirmedStock}
              </p>
            </div>
          </div>

          <div className="flex items-center justify-between gap-4 pt-2">
            <div className="inline-flex items-center border border-slate-200 rounded-lg bg-slate-50">
              <button
                type="button"
                aria-label="Decrease quantity"
                disabled={qty <= 1 || outOfStock}
                onClick={() => setQty((q) => Math.max(1, q - 1))}
                className="p-2.5 text-slate-700 disabled:text-slate-300 cursor-pointer disabled:cursor-not-allowed"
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
                className="p-2.5 text-slate-700 disabled:text-slate-300 cursor-pointer disabled:cursor-not-allowed"
              >
                <Plus className="w-4 h-4" />
              </button>
            </div>

            <button
              type="button"
              disabled={outOfStock || submitting}
              onClick={handleReserve}
              className="flex-1 px-6 py-3 text-sm font-semibold text-white bg-emerald-700 hover:bg-emerald-800 disabled:bg-slate-200 disabled:text-slate-500 rounded-lg transition-colors cursor-pointer disabled:cursor-not-allowed"
            >
              {submitting ? 'Reserving atomically...' : outOfStock ? 'Sold out' : `Reserve ${qty} unit${qty > 1 ? 's' : ''}`}
            </button>
          </div>

          <div className="flex items-start gap-2 text-xs text-slate-500 pt-2">
            <ShieldCheck className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
            <span>
              Authoritative PostgreSQL row read (version {data.inventory.version}). Reserving holds
              inventory for 5 minutes while you complete checkout.
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}

export type { CatalogProduct };

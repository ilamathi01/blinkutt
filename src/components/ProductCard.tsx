import { useState } from 'react';
import { Package } from 'lucide-react';
import type { CatalogProduct } from '../types.ts';
import { formatINR, safeDiscountPct } from '../lib/api.ts';

interface ProductCardProps {
  product: CatalogProduct;
  onSelect: (product: CatalogProduct) => void;
  onReserve: (product: CatalogProduct) => void;
  reserving: boolean;
}

export function ProductCard({ product, onSelect, onReserve, reserving }: ProductCardProps) {
  const [imgError, setImgError] = useState(false);
  const discount = safeDiscountPct(product.priceCents, product.mrpCents);
  const outOfStock = product.availableStock <= 0;

  return (
    <article className="group flex flex-col bg-white border border-slate-200 rounded-xl overflow-hidden transition-transform duration-200 hover:-translate-y-0.5 hover:shadow-sm">
      <button
        type="button"
        onClick={() => onSelect(product)}
        className="relative aspect-[4/3] w-full bg-slate-100 overflow-hidden text-left cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700"
      >
        {!imgError ? (
          <img
            src={product.imageUrl}
            alt={product.name}
            referrerPolicy="no-referrer"
            onError={() => setImgError(true)}
            className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
          />
        ) : (
          <div className="w-full h-full flex flex-col items-center justify-center bg-gradient-to-br from-slate-100 to-slate-200 text-slate-400">
            <Package className="w-8 h-8 mb-2 stroke-[1.5]" />
            <span className="text-xs font-medium text-slate-500 px-3 text-center truncate max-w-full">
              {product.name}
            </span>
          </div>
        )}
      </button>

      <div className="flex flex-col flex-1 p-5 gap-3">
        <div className="flex items-center gap-2 text-xs text-slate-500">
          <span>{product.category}</span>
          <span aria-hidden="true">·</span>
          <span>{product.unitLabel}</span>
          {discount > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span className="text-emerald-700 font-medium">{discount}% off</span>
            </>
          )}
        </div>

        <button
          type="button"
          onClick={() => onSelect(product)}
          className="text-left cursor-pointer focus:outline-none focus-visible:underline"
        >
          <h3 className="font-display text-base font-semibold text-slate-900 leading-snug line-clamp-1">
            {product.name}
          </h3>
        </button>

        <div className="mt-auto pt-2 flex items-center justify-between gap-4 border-t border-slate-100">
          <div className="flex flex-col">
            <div className="flex items-baseline gap-2">
              <span className="font-mono text-base font-semibold text-slate-900 tabular-nums">
                {formatINR(product.priceCents)}
              </span>
              {product.mrpCents > product.priceCents && (
                <span className="font-mono text-xs text-slate-400 line-through tabular-nums">
                  {formatINR(product.mrpCents)}
                </span>
              )}
            </div>
            <span
              className={`text-xs tabular-nums ${
                outOfStock
                  ? 'text-red-700 font-medium'
                  : product.availableStock <= 10
                    ? 'text-amber-700 font-medium'
                    : 'text-slate-500'
              }`}
            >
              {outOfStock ? 'Sold out' : `${product.availableStock} left`}
            </span>
          </div>

          <button
            type="button"
            disabled={outOfStock || reserving}
            onClick={() => onReserve(product)}
            className="px-4 py-2 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700 disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-slate-400 bg-emerald-700 text-white hover:bg-emerald-800"
          >
            {reserving ? 'Holding...' : outOfStock ? 'Unavailable' : 'Reserve'}
          </button>
        </div>
      </div>
    </article>
  );
}

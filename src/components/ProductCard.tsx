import { useState } from 'react';
import { ArrowUpRight, Package } from 'lucide-react';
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
  const lowStock = !outOfStock && product.availableStock <= 10;

  return (
    <article className="group flex flex-col bg-white rounded-2xl overflow-hidden surface-hairline transition-[transform,box-shadow] duration-200 ease-settle hover:-translate-y-0.5 hover:shadow-[0_12px_32px_-16px_rgba(11,18,32,0.18)]">
      <button
        type="button"
        onClick={() => onSelect(product)}
        className="relative aspect-[4/3] w-full bg-[#eef0f3] overflow-hidden text-left cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-800 focus-visible:ring-inset"
      >
        {!imgError ? (
          <img
            src={product.imageUrl}
            alt={product.name}
            referrerPolicy="no-referrer"
            onError={() => setImgError(true)}
            className={`w-full h-full object-cover transition-transform duration-500 ease-settle group-hover:scale-[1.035] ${
              outOfStock ? 'grayscale-[35%] opacity-85' : ''
            }`}
          />
        ) : (
          <div className="w-full h-full flex flex-col items-center justify-center bg-gradient-to-br from-slate-100 to-slate-200 text-slate-400">
            <Package className="w-8 h-8 mb-2 stroke-[1.5]" />
            <span className="text-xs font-medium text-slate-600 px-4 text-center truncate max-w-full">
              {product.name}
            </span>
          </div>
        )}
      </button>

      <div className="flex flex-col flex-1 p-5 sm:p-6 gap-3">
        <div className="flex items-center justify-between gap-2 text-xs text-slate-500">
          <div className="flex items-center gap-1.5 min-w-0 truncate">
            <span>{product.category}</span>
            <span aria-hidden="true">·</span>
            <span>{product.unitLabel}</span>
          </div>
          {discount > 0 && (
            <span className="text-emerald-800 font-medium whitespace-nowrap shrink-0 tabular-nums">
              {discount}% off
            </span>
          )}
        </div>

        <button
          type="button"
          onClick={() => onSelect(product)}
          className="text-left cursor-pointer focus:outline-none focus-visible:underline"
        >
          <h3 className="font-display text-[17px] font-semibold text-[#0b1220] tracking-[-0.015em] leading-snug line-clamp-1 group-hover:text-emerald-900 transition-colors">
            {product.name}
          </h3>
        </button>

        <div className="mt-auto pt-4 flex items-center justify-between gap-4 border-t divider-hairline">
          <div className="flex flex-col gap-0.5 min-w-0">
            <div className="flex items-baseline gap-2">
              <span className="font-mono text-[15px] font-semibold text-[#0b1220] tabular-nums">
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
                  : lowStock
                    ? 'text-amber-700 font-medium'
                    : 'text-slate-500'
              }`}
            >
              {outOfStock ? 'Sold out at this store' : `${product.availableStock} available`}
            </span>
          </div>

          {outOfStock ? (
            <button
              type="button"
              onClick={() => onSelect(product)}
              className="inline-flex items-center gap-1 px-3.5 py-2 text-xs font-semibold text-[#0b1220] bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-800"
            >
              Nearby
              <ArrowUpRight className="w-3.5 h-3.5" />
            </button>
          ) : (
            <button
              type="button"
              disabled={reserving}
              onClick={() => onReserve(product)}
              className="px-4 py-2 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-800 disabled:cursor-not-allowed disabled:opacity-60 bg-[#0b1220] text-white hover:bg-emerald-800"
            >
              {reserving ? 'Holding...' : 'Reserve'}
            </button>
          )}
        </div>
      </div>
    </article>
  );
}

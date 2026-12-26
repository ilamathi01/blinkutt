import { useEffect, useMemo, useState } from 'react';
import { RefreshCw, Search, ShieldCheck, Store } from 'lucide-react';
import type { CatalogProduct, StoreInfo } from '../types.ts';
import { ProductCard } from './ProductCard.tsx';

interface StorefrontViewProps {
  mode: 'home' | 'catalog';
  stores: StoreInfo[];
  selectedStoreId: string;
  onStoreChange: (storeId: string) => void;
  products: CatalogProduct[];
  catalogSource: string;
  staleWarning: boolean;
  loading: boolean;
  reservingProductId: string | null;
  onRefresh: (fresh?: boolean) => void;
  onSelectProduct: (product: CatalogProduct) => void;
  onReserve: (product: CatalogProduct) => void;
  onNavigateCatalog: () => void;
  onNavigateWaitingRoom: () => void;
}

const CATEGORIES = ['All', 'Dry Fruits', 'Pantry', 'Beverages', 'Dairy', 'Sweets', 'Fresh'];

function useFlashCountdown() {
  const [remaining, setRemaining] = useState({ hh: '00', mm: '42', ss: '18' });

  useEffect(() => {
    const tick = () => {
      const now = new Date();
      const target = new Date(now);
      target.setHours(20, 0, 0, 0);
      if (target.getTime() <= now.getTime()) {
        target.setDate(target.getDate() + 1);
      }
      const diffSec = Math.max(0, Math.floor((target.getTime() - now.getTime()) / 1000));
      const hh = String(Math.floor(diffSec / 3600)).padStart(2, '0');
      const mm = String(Math.floor((diffSec % 3600) / 60)).padStart(2, '0');
      const ss = String(diffSec % 60).padStart(2, '0');
      setRemaining({ hh, mm, ss });
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, []);

  return remaining;
}

export function StorefrontView({
  mode,
  stores,
  selectedStoreId,
  onStoreChange,
  products,
  catalogSource,
  staleWarning,
  loading,
  reservingProductId,
  onRefresh,
  onSelectProduct,
  onReserve,
  onNavigateCatalog,
  onNavigateWaitingRoom,
}: StorefrontViewProps) {
  const [category, setCategory] = useState('All');
  const [search, setSearch] = useState('');
  const countdown = useFlashCountdown();

  const filteredProducts = useMemo(() => {
    return products.filter((p) => {
      const catOk = category === 'All' || p.category === category;
      const q = search.trim().toLowerCase();
      const searchOk =
        !q ||
        p.name.toLowerCase().includes(q) ||
        p.category.toLowerCase().includes(q) ||
        p.sku.toLowerCase().includes(q);
      return catOk && searchOk;
    });
  }, [products, category, search]);

  const activeStore = stores.find((s) => s.id === selectedStoreId);
  const displayedProducts = mode === 'home' ? filteredProducts.slice(0, 6) : filteredProducts;

  return (
    <div className="max-w-[1240px] mx-auto px-6 lg:px-8 py-10 space-y-12">
      {mode === 'home' && (
        <section className="space-y-8">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-stretch">
            <div className="lg:col-span-6 flex flex-col justify-center gap-6 py-4">
              <div className="flex items-center gap-2 text-xs font-medium text-slate-500">
                <span>Festival Drop</span>
                <span aria-hidden="true">·</span>
                <span>500 Dark Stores</span>
                <span aria-hidden="true">·</span>
                <span>20 Featured Products</span>
              </div>

              <h1 className="font-display text-4xl sm:text-5xl font-bold tracking-tight text-slate-900 leading-[1.08] text-balance">
                Festive essentials reserved atomically in milliseconds.
              </h1>

              <p className="text-base text-slate-600 max-w-xl leading-relaxed">
                Every reservation holds real stock inside a transactional PostgreSQL ledger with
                strict non-negative constraints and signed payment settlement. No overselling during
                peak 8 PM spikes.
              </p>

              <div className="flex flex-wrap items-center gap-3 pt-1">
                <button
                  type="button"
                  onClick={onNavigateCatalog}
                  className="px-6 py-3 text-sm font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Browse Full Drop
                </button>
                <button
                  type="button"
                  onClick={onNavigateWaitingRoom}
                  className="px-5 py-3 text-sm font-semibold text-slate-900 bg-white border border-slate-200 hover:border-slate-300 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Enter Waiting Room
                </button>
              </div>
            </div>

            <div className="lg:col-span-6 relative rounded-2xl overflow-hidden bg-slate-100 border border-slate-200 min-h-[300px]">
              <img
                src="/src/assets/images/hero_festival_grocery_1798309125598.jpg"
                alt="Curated festive gourmet grocery collection"
                referrerPolicy="no-referrer"
                className="w-full h-full object-cover"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 lg:grid-cols-4 border-t border-b border-slate-200 py-5 gap-6">
            <div>
              <p className="text-xs text-slate-500">Next 8 PM Drop In</p>
              <p className="font-mono text-xl font-semibold text-slate-900 tabular-nums mt-1">
                {countdown.hh}:{countdown.mm}:{countdown.ss}
              </p>
            </div>
            <div>
              <p className="text-xs text-slate-500">Active Dark Store</p>
              <p className="font-display text-base font-semibold text-slate-900 mt-1 truncate">
                {activeStore ? activeStore.name : selectedStoreId}
              </p>
            </div>
            <div>
              <p className="text-xs text-slate-500">Reservation Window</p>
              <p className="font-mono text-xl font-semibold text-slate-900 tabular-nums mt-1">
                5:00 min
              </p>
            </div>
            <div>
              <p className="text-xs text-slate-500">Stock Guarantee</p>
              <p className="font-display text-base font-semibold text-emerald-700 mt-1 flex items-center gap-1.5">
                <ShieldCheck className="w-4 h-4 shrink-0" />
                Zero Oversell
              </p>
            </div>
          </div>
        </section>
      )}

      <section className="space-y-6">
        <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 border-b border-slate-200 pb-5">
          <div>
            <h2 className="font-display text-2xl font-bold text-slate-900 tracking-tight">
              {mode === 'home' ? 'Featured Flash Drop' : 'Store Product Catalog'}
            </h2>
            <p className="text-sm text-slate-500 mt-1 flex flex-wrap items-center gap-2">
              <span>Store: {selectedStoreId}</span>
              <span aria-hidden="true">·</span>
              <span>Source: {catalogSource.replace('_', ' ')}</span>
              {staleWarning && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="text-amber-700">
                    Read model snapshot (validated atomically on reserve)
                  </span>
                </>
              )}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <label className="relative flex items-center">
              <Store className="w-4 h-4 text-slate-400 absolute left-3 pointer-events-none" />
              <select
                value={selectedStoreId}
                onChange={(e) => onStoreChange(e.target.value)}
                aria-label="Select dark store"
                className="pl-9 pr-8 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-700"
              >
                {stores.length > 0 ? (
                  stores.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.id} — {s.zone}
                    </option>
                  ))
                ) : (
                  <option value="store-1">store-1</option>
                )}
              </select>
            </label>

            <button
              type="button"
              onClick={() => onRefresh(true)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>
        </div>

        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg overflow-x-auto max-w-full">
            {CATEGORIES.map((cat) => (
              <button
                key={cat}
                type="button"
                onClick={() => setCategory(cat)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  category === cat
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {cat}
              </button>
            ))}
          </div>

          <label className="relative w-full md:w-64">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search products or SKU"
              className="w-full pl-9 pr-3 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-700"
            />
          </label>
        </div>

        {loading && products.length === 0 ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
            {Array.from({ length: 6 }).map((_, idx) => (
              <div
                key={idx}
                className="bg-white border border-slate-200 rounded-xl overflow-hidden animate-pulse"
              >
                <div className="aspect-[4/3] bg-slate-200" />
                <div className="p-5 space-y-3">
                  <div className="h-3 bg-slate-200 rounded w-1/3" />
                  <div className="h-5 bg-slate-200 rounded w-3/4" />
                  <div className="h-9 bg-slate-100 rounded w-full mt-4" />
                </div>
              </div>
            ))}
          </div>
        ) : displayedProducts.length === 0 ? (
          <div className="bg-white border border-slate-200 rounded-xl p-12 text-center space-y-3">
            <p className="font-display text-lg font-semibold text-slate-900">
              No inventory records loaded for {selectedStoreId}
            </p>
            <p className="text-sm text-slate-500 max-w-md mx-auto">
              Seed the 500 dark stores and 20 flash-sale products from the Admin Dashboard, or try
              clearing your search filter.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
            {displayedProducts.map((product) => (
              <ProductCard
                key={product.productId}
                product={product}
                onSelect={onSelectProduct}
                onReserve={onReserve}
                reserving={reservingProductId === product.productId}
              />
            ))}
          </div>
        )}

        {mode === 'home' && filteredProducts.length > 6 && (
          <div className="pt-2 flex justify-center">
            <button
              type="button"
              onClick={onNavigateCatalog}
              className="px-6 py-2.5 text-sm font-semibold text-slate-900 bg-white border border-slate-200 hover:border-slate-300 rounded-lg transition-colors cursor-pointer"
            >
              View all {filteredProducts.length} products
            </button>
          </div>
        )}
      </section>
    </div>
  );
}

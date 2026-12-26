import { useEffect, useMemo, useState } from 'react';
import { ArrowRight, RefreshCw, Search, ShieldCheck, Store } from 'lucide-react';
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
  onNavigateAdmin: () => void;
  onNavigateAiOps: () => void;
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
  onNavigateAdmin,
  onNavigateAiOps,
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
  const totalAvailableHere = products.reduce((sum, p) => sum + Math.max(0, p.availableStock), 0);

  return (
    <div className="max-w-[1280px] mx-auto px-6 lg:px-8 py-10 lg:py-14 space-y-16 lg:space-y-20">
      {mode === 'home' && (
        <section className="space-y-10">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-10 lg:gap-12 items-stretch">
            <div className="lg:col-span-6 flex flex-col justify-center gap-7 py-2">
              <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-slate-500">
                <span>Festival Drop</span>
                <span aria-hidden="true">·</span>
                <span>500 Dark Stores</span>
                <span aria-hidden="true">·</span>
                <span>50,000 Seeded Units</span>
              </div>

              <h1 className="font-display text-[clamp(2.35rem,4.4vw,3.75rem)] font-bold tracking-[-0.035em] text-[#0b1220] leading-[1.04] text-balance">
                Flash commerce built to never oversell.
              </h1>

              <p className="text-[16px] text-slate-600 max-w-xl leading-[1.65]">
                Blinkut pairs a flagship quick-commerce storefront with an atomic PostgreSQL
                inventory ledger, idempotent payment sagas, and automatic nearest-store fulfillment
                routing engineered for 8 PM festival spikes.
              </p>

              <div className="flex flex-wrap items-center gap-3 pt-1">
                <button
                  type="button"
                  onClick={onNavigateCatalog}
                  className="inline-flex items-center gap-2 px-6 py-3 text-sm font-semibold text-white bg-emerald-800 hover:bg-emerald-900 rounded-xl transition-colors whitespace-nowrap shrink-0 cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-800 focus-visible:ring-offset-2"
                >
                  Shop Live Drop
                  <ArrowRight className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={onNavigateAdmin}
                  className="px-6 py-3 text-sm font-semibold text-[#0b1220] bg-white surface-hairline hover:bg-slate-50 rounded-xl transition-colors whitespace-nowrap shrink-0 cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-800 focus-visible:ring-offset-2"
                >
                  Open Operations Console
                </button>
              </div>
            </div>

            <div className="lg:col-span-6 relative rounded-2xl overflow-hidden bg-[#e9ecf0] surface-hairline min-h-[340px] lg:min-h-[440px]">
              <img
                src="/src/assets/images/hero_festival_grocery_1798309125598.jpg"
                alt="Curated festive gourmet grocery drop"
                referrerPolicy="no-referrer"
                className="w-full h-full object-cover"
              />
              <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 via-black/35 to-transparent p-6 sm:p-7 flex items-end justify-between gap-4">
                <div>
                  <p className="text-xs font-medium text-white/80">Next 8 PM Drop Window</p>
                  <p className="font-mono text-2xl sm:text-3xl font-semibold text-white tabular-nums tracking-tight mt-0.5">
                    {countdown.hh}:{countdown.mm}:{countdown.ss}
                  </p>
                </div>
                <div className="text-right">
                  <p className="text-xs font-medium text-white/80">Active Node</p>
                  <p className="font-display text-sm font-semibold text-white mt-0.5">
                    {activeStore ? activeStore.zone : selectedStoreId}
                  </p>
                </div>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 lg:grid-cols-4 border-t border-b divider-hairline py-6 gap-6">
            <div>
              <p className="text-xs text-slate-500">Inventory Integrity</p>
              <p className="font-display text-lg font-semibold text-emerald-800 mt-1 flex items-center gap-1.5">
                <ShieldCheck className="w-4 h-4 shrink-0" />
                Zero Oversell
              </p>
            </div>
            <div>
              <p className="text-xs text-slate-500">Units Ready at {selectedStoreId}</p>
              <p className="font-mono text-xl font-semibold text-[#0b1220] tabular-nums mt-1">
                {totalAvailableHere.toLocaleString()}
              </p>
            </div>
            <div>
              <p className="text-xs text-slate-500">Reservation Hold Window</p>
              <p className="font-mono text-xl font-semibold text-[#0b1220] tabular-nums mt-1">
                5:00 min
              </p>
            </div>
            <div>
              <p className="text-xs text-slate-500">Fulfillment Network</p>
              <p className="font-mono text-xl font-semibold text-[#0b1220] tabular-nums mt-1">
                500 stores
              </p>
            </div>
          </div>
        </section>
      )}

      <section className="space-y-7">
        <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 border-b divider-hairline pb-5">
          <div>
            <h2 className="font-display text-2xl sm:text-3xl font-bold text-[#0b1220] tracking-[-0.025em]">
              {mode === 'home' ? 'Featured Festival Collection' : 'Dark-Store Live Catalog'}
            </h2>
            <p className="text-sm text-slate-500 mt-1.5 flex flex-wrap items-center gap-2">
              <span>{activeStore ? `${activeStore.name} (${activeStore.city})` : selectedStoreId}</span>
              <span aria-hidden="true">·</span>
              <span>Source: {catalogSource.replace('_', ' ')}</span>
              {staleWarning && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="text-amber-700">
                    Read-model snapshot (verified atomically on reserve)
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
                className="pl-9 pr-8 py-2.5 text-sm bg-white surface-hairline rounded-xl text-[#0b1220] focus:outline-none focus:ring-2 focus:ring-emerald-800 cursor-pointer"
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
              className="inline-flex items-center gap-1.5 px-4 py-2.5 text-sm font-medium text-slate-700 bg-white surface-hairline hover:bg-slate-50 rounded-xl transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>
        </div>

        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="flex items-center gap-1 p-1 bg-slate-200/60 rounded-xl overflow-x-auto max-w-full">
            {CATEGORIES.map((cat) => (
              <button
                key={cat}
                type="button"
                onClick={() => setCategory(cat)}
                className={`px-3.5 py-1.5 text-xs font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  category === cat
                    ? 'bg-white text-[#0b1220] shadow-xs'
                    : 'text-slate-600 hover:text-[#0b1220]'
                }`}
              >
                {cat}
              </button>
            ))}
          </div>

          <label className="relative w-full md:w-72">
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search products, category, or SKU"
              className="w-full pl-10 pr-3.5 py-2.5 text-sm bg-white surface-hairline rounded-xl text-[#0b1220] placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-800"
            />
          </label>
        </div>

        {loading && products.length === 0 ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6 lg:gap-7">
            {Array.from({ length: 6 }).map((_, idx) => (
              <div
                key={idx}
                className="bg-white surface-hairline rounded-2xl overflow-hidden animate-pulse"
              >
                <div className="aspect-[4/3] bg-slate-200/70" />
                <div className="p-6 space-y-3">
                  <div className="h-3 bg-slate-200 rounded w-1/3" />
                  <div className="h-5 bg-slate-200 rounded w-3/4" />
                  <div className="h-10 bg-slate-100 rounded-lg w-full mt-4" />
                </div>
              </div>
            ))}
          </div>
        ) : displayedProducts.length === 0 ? (
          <div className="bg-white surface-hairline rounded-2xl p-12 text-center space-y-3">
            <p className="font-display text-lg font-semibold text-[#0b1220]">
              No matching inventory for {selectedStoreId}
            </p>
            <p className="text-sm text-slate-500 max-w-md mx-auto">
              Clear your search filter or switch to another dark store to inspect live stock.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6 lg:gap-7">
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
              className="inline-flex items-center gap-2 px-6 py-3 text-sm font-semibold text-[#0b1220] bg-white surface-hairline hover:bg-slate-50 rounded-xl transition-colors cursor-pointer"
            >
              View all {filteredProducts.length} products
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        )}
      </section>

      {mode === 'home' && (
        <section className="border-t divider-hairline pt-14 space-y-10">
          <div className="max-w-2xl space-y-2">
            <p className="text-xs font-medium text-slate-500">Distributed Systems Architecture</p>
            <h2 className="font-display text-2xl sm:text-3xl font-bold text-[#0b1220] tracking-[-0.025em] text-balance">
              Three guarantees behind every single order.
            </h2>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-8 lg:gap-10">
            <div className="flex flex-col justify-between gap-5 border-t divider-hairline pt-6">
              <div className="space-y-2.5">
                <h3 className="font-display text-lg font-semibold text-[#0b1220]">
                  01. Atomic Stock Ledger
                </h3>
                <p className="text-sm text-slate-600 leading-relaxed">
                  Every reserve runs a conditional PostgreSQL update with non-negative CHECK
                  constraints and row-level locking, eliminating oversells even under massive spikes.
                </p>
              </div>
              <button
                type="button"
                onClick={onNavigateWaitingRoom}
                className="inline-flex items-center gap-1.5 text-sm font-semibold text-emerald-800 hover:text-emerald-900 cursor-pointer w-fit"
              >
                Explore traffic shaping
                <ArrowRight className="w-4 h-4" />
              </button>
            </div>

            <div className="flex flex-col justify-between gap-5 border-t divider-hairline pt-6">
              <div className="space-y-2.5">
                <h3 className="font-display text-lg font-semibold text-[#0b1220]">
                  02. Idempotent Checkout Saga
                </h3>
                <p className="text-sm text-slate-600 leading-relaxed">
                  Enforced Idempotency-Key hashing, raw-body HMAC-SHA256 signed webhooks with replay
                  protection, and automatic compensating releases protect every transaction.
                </p>
              </div>
              <button
                type="button"
                onClick={onNavigateAdmin}
                className="inline-flex items-center gap-1.5 text-sm font-semibold text-emerald-800 hover:text-emerald-900 cursor-pointer w-fit"
              >
                Run live stress test
                <ArrowRight className="w-4 h-4" />
              </button>
            </div>

            <div className="flex flex-col justify-between gap-5 border-t divider-hairline pt-6">
              <div className="space-y-2.5">
                <h3 className="font-display text-lg font-semibold text-[#0b1220]">
                  03. Outbox, Routing & AI Ops
                </h3>
                <p className="text-sm text-slate-600 leading-relaxed">
                  Transactional outbox sync keeps read models fresh without dual writes, nearest-store
                  routing recovers sold-out baskets, and AI Ops diagnoses spikes from real logs.
                </p>
              </div>
              <button
                type="button"
                onClick={onNavigateAiOps}
                className="inline-flex items-center gap-1.5 text-sm font-semibold text-emerald-800 hover:text-emerald-900 cursor-pointer w-fit"
              >
                Open AI Ops Copilot
                <ArrowRight className="w-4 h-4" />
              </button>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}

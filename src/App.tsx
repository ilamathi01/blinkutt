import { useCallback, useEffect, useState } from 'react';
import { onAuthStateChanged } from 'firebase/auth';
import { Menu, ShoppingBag, X } from 'lucide-react';
import type {
  AppRoute,
  AuthUser,
  CatalogProduct,
  ReservationItem,
  StoreInfo,
} from './types.ts';
import {
  authFetch,
  auth,
  clearDemoSession,
  initDemoSession,
  logOut,
  signInWithGoogle,
} from './lib/firebase.ts';
import { StorefrontView } from './components/StorefrontView.tsx';
import { ProductDetailView } from './components/ProductDetailView.tsx';
import { WaitingRoomView } from './components/WaitingRoomView.tsx';
import { CartCheckoutView } from './components/CartCheckoutView.tsx';
import { OrdersView } from './components/OrdersView.tsx';
import { AdminDashboardView } from './components/AdminDashboardView.tsx';
import { AiOpsView } from './components/AiOpsView.tsx';

function parseHashRoute(): { route: AppRoute; productId: string | null } {
  const raw = window.location.hash.replace(/^#/, '').trim();
  if (!raw || raw === 'home') return { route: 'home', productId: null };
  if (raw.startsWith('product/')) {
    return { route: 'product', productId: decodeURIComponent(raw.slice('product/'.length)) };
  }
  const allowed: AppRoute[] = [
    'home',
    'catalog',
    'waiting-room',
    'cart',
    'checkout',
    'order-confirmation',
    'orders',
    'admin',
    'ai-ops',
  ];
  if (allowed.includes(raw as AppRoute)) {
    return { route: raw as AppRoute, productId: null };
  }
  return { route: 'home', productId: null };
}

export default function App() {
  const [route, setRoute] = useState<AppRoute>(() => parseHashRoute().route);
  const [selectedProductId, setSelectedProductId] = useState<string | null>(
    () => parseHashRoute().productId,
  );
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [user, setUser] = useState<AuthUser | null>(null);
  const [stores, setStores] = useState<StoreInfo[]>([]);
  const [selectedStoreId, setSelectedStoreId] = useState('store-1');
  const [products, setProducts] = useState<CatalogProduct[]>([]);
  const [catalogSource, setCatalogSource] = useState('read_model');
  const [staleWarning, setStaleWarning] = useState(false);
  const [loadingCatalog, setLoadingCatalog] = useState(true);
  const [reservingProductId, setReservingProductId] = useState<string | null>(null);

  const [reservations, setReservations] = useState<ReservationItem[]>([]);
  const [selectedReservationId, setSelectedReservationId] = useState<string | null>(null);
  const [activeOrderId, setActiveOrderId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ msg: string; type: 'success' | 'error' } | null>(null);

  const notify = useCallback((msg: string, type: 'success' | 'error' = 'success') => {
    setToast({ msg, type });
    setTimeout(() => {
      setToast((prev) => (prev?.msg === msg ? null : prev));
    }, 4500);
  }, []);

  const navigate = useCallback((nextRoute: AppRoute, productId?: string) => {
    setRoute(nextRoute);
    if (productId) {
      setSelectedProductId(productId);
      window.location.hash = `product/${encodeURIComponent(productId)}`;
    } else {
      window.location.hash = nextRoute;
    }
    setMobileMenuOpen(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, []);

  useEffect(() => {
    const onHashChange = () => {
      const parsed = parseHashRoute();
      setRoute(parsed.route);
      if (parsed.productId) setSelectedProductId(parsed.productId);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  // Auth listener synced with backend profile; auto-acquires a signed demo workspace session
  // so visitors & judges can explore every workflow immediately without a login wall.
  useEffect(() => {
    return onAuthStateChanged(auth, async (fbUser) => {
      if (!fbUser) {
        const demo = await initDemoSession();
        if (demo) {
          setUser(demo.user);
        } else {
          setUser(null);
          setReservations([]);
        }
        return;
      }
      clearDemoSession();
      try {
        const res = await authFetch('/api/auth/me');
        if (res.ok) {
          const json = await res.json();
          setUser(json.user);
        }
      } catch {
        setUser(null);
      }
    });
  }, []);

  const loadStores = useCallback(async () => {
    try {
      const res = await fetch('/api/stores');
      if (res.ok) {
        const json = await res.json();
        setStores(json.stores ?? []);
      }
    } catch {
      setStores([]);
    }
  }, []);

  const loadCatalog = useCallback(
    async (storeId: string, fresh = false) => {
      setLoadingCatalog(true);
      try {
        const url = `/api/stores/${encodeURIComponent(storeId)}/products${fresh ? '?fresh=true' : ''}`;
        const res = await fetch(url);
        if (res.ok) {
          const json = await res.json();
          setProducts(json.products ?? []);
          setCatalogSource(json.source ?? 'read_model');
          setStaleWarning(Boolean(json.staleWarning));
        }
      } finally {
        setLoadingCatalog(false);
      }
    },
    [],
  );

  const loadReservations = useCallback(async () => {
    try {
      const res = await authFetch('/api/reservations');
      if (res.ok) {
        const json = await res.json();
        setReservations(json.reservations ?? []);
      }
    } catch {
      // Ignore transient errors during refresh
    }
  }, []);

  useEffect(() => {
    void loadStores();
  }, [loadStores]);

  useEffect(() => {
    void loadCatalog(selectedStoreId);
  }, [selectedStoreId, loadCatalog]);

  useEffect(() => {
    if (user) void loadReservations();
  }, [user, loadReservations]);

  const handleSignIn = async () => {
    try {
      await signInWithGoogle();
      notify('Signed in successfully.', 'success');
    } catch {
      notify('Sign-in was cancelled or failed. Please try again.', 'error');
    }
  };

  const handleSignOut = async () => {
    await logOut();
    notify('Signed out.', 'success');
  };

  const handleReserve = async (storeId: string, productId: string, qty: number) => {
    setReservingProductId(productId);
    try {
      const res = await authFetch('/api/cart/reserve', {
        method: 'POST',
        body: JSON.stringify({ store_id: storeId, product_id: productId, qty }),
      });
      const json = await res.json().catch(() => ({}));
      if (res.status === 429) {
        notify(`Traffic shed (429). Retry after ${json.retry_after_seconds ?? 1}s.`, 'error');
        return;
      }
      if (!res.ok) {
        notify(json.error || 'Could not reserve inventory.', 'error');
        return;
      }
      notify(`Reserved ${qty} unit(s). Hold ID: ${json.reservation_id.slice(0, 12)}...`, 'success');
      await Promise.all([loadReservations(), loadCatalog(storeId, true)]);
      setSelectedReservationId(json.reservation_id);
      navigate('cart');
    } finally {
      setReservingProductId(null);
    }
  };

  const activeCartCount = reservations.filter((r) => r.status === 'RESERVED').length;

  const navLinks: Array<{ id: AppRoute; label: string }> = [
    { id: 'catalog', label: 'Storefront' },
    { id: 'waiting-room', label: 'Waiting Room' },
    { id: 'orders', label: 'Orders' },
    { id: 'admin', label: 'Admin' },
    { id: 'ai-ops', label: 'AI Ops' },
  ];

  return (
    <div className="min-h-screen flex flex-col bg-[#f7f8fa] text-[#0b1220]">
      <header className="sticky top-0 z-30 bg-white/90 backdrop-blur-md border-b divider-hairline">
        <div className="max-w-[1280px] mx-auto px-6 lg:px-8 h-16 flex items-center justify-between gap-8">
          <button
            type="button"
            onClick={() => navigate('home')}
            className="font-display text-[20px] font-bold tracking-[-0.03em] text-[#0b1220] whitespace-nowrap shrink-0 cursor-pointer"
          >
            Blinkut
          </button>

          <nav className="hidden md:flex items-center gap-7 text-sm font-medium text-slate-600">
            {navLinks.map((link) => {
              const active =
                route === link.id || (link.id === 'catalog' && (route === 'home' || route === 'product'));
              return (
                <button
                  key={link.id}
                  type="button"
                  onClick={() => navigate(link.id)}
                  className={`py-1 border-b-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    active
                      ? 'border-emerald-800 text-[#0b1220]'
                      : 'border-transparent hover:text-[#0b1220]'
                  }`}
                >
                  {link.label}
                </button>
              );
            })}
          </nav>

          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={() => navigate('cart')}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-[#0b1220] hover:bg-emerald-900 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <ShoppingBag className="w-3.5 h-3.5" />
              Cart ({activeCartCount})
            </button>

            <button
              type="button"
              onClick={() => setMobileMenuOpen((v) => !v)}
              aria-label="Toggle navigation menu"
              className="md:hidden p-2 text-slate-700 rounded-lg hover:bg-slate-100 cursor-pointer"
            >
              {mobileMenuOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
            </button>
          </div>
        </div>

        {mobileMenuOpen && (
          <nav className="md:hidden border-t divider-hairline bg-white px-6 py-4 flex flex-col gap-3 text-sm font-medium">
            {navLinks.map((link) => (
              <button
                key={link.id}
                type="button"
                onClick={() => navigate(link.id)}
                className="text-left py-1.5 text-slate-700 hover:text-emerald-800 cursor-pointer"
              >
                {link.label}
              </button>
            ))}
          </nav>
        )}
      </header>

      {toast && (
        <div
          role="status"
          className={`fixed bottom-5 right-5 z-50 max-w-sm px-4 py-3 rounded-xl border shadow-lg text-sm font-medium ${
            toast.type === 'error'
              ? 'bg-red-50 border-red-200 text-red-900'
              : 'bg-[#0b1220] border-slate-800 text-white'
          }`}
        >
          {toast.msg}
        </div>
      )}

      <main className="flex-1">
        {(route === 'home' || route === 'catalog') && (
          <StorefrontView
            mode={route}
            stores={stores}
            selectedStoreId={selectedStoreId}
            onStoreChange={setSelectedStoreId}
            products={products}
            catalogSource={catalogSource}
            staleWarning={staleWarning}
            loading={loadingCatalog}
            reservingProductId={reservingProductId}
            onRefresh={(fresh) => void loadCatalog(selectedStoreId, fresh)}
            onSelectProduct={(p) => navigate('product', p.productId)}
            onReserve={(p) => void handleReserve(p.storeId, p.productId, 1)}
            onNavigateCatalog={() => navigate('catalog')}
            onNavigateWaitingRoom={() => navigate('waiting-room')}
            onNavigateAdmin={() => navigate('admin')}
            onNavigateAiOps={() => navigate('ai-ops')}
          />
        )}

        {route === 'product' && selectedProductId && (
          <ProductDetailView
            storeId={selectedStoreId}
            productId={selectedProductId}
            onBack={() => navigate('catalog')}
            onSwitchStore={(nextStoreId) => {
              setSelectedStoreId(nextStoreId);
              notify(`Switched fulfillment node to ${nextStoreId}.`, 'success');
            }}
            onReserve={(sId, pId, qty) => handleReserve(sId, pId, qty)}
          />
        )}

        {route === 'waiting-room' && (
          <WaitingRoomView
            storeId={selectedStoreId}
            onEnterCatalog={() => navigate('catalog')}
          />
        )}

        {(route === 'cart' || route === 'checkout' || route === 'order-confirmation') && (
          <CartCheckoutView
            mode={route}
            reservations={reservations}
            selectedReservationId={selectedReservationId}
            activeOrderId={activeOrderId}
            isAuthenticated={Boolean(user)}
            onSignIn={handleSignIn}
            onSelectReservation={(id) => {
              setSelectedReservationId(id);
              navigate('checkout');
            }}
            onOrderCreated={(orderId) => {
              setActiveOrderId(orderId);
              navigate('order-confirmation');
            }}
            onRefreshReservations={() => void loadReservations()}
            onNavigateOrders={() => navigate('orders')}
            onNavigateCatalog={() => navigate('catalog')}
            onNotify={notify}
          />
        )}

        {route === 'orders' && (
          <OrdersView
            isAuthenticated={Boolean(user)}
            onSignIn={handleSignIn}
            onOpenOrderConfirmation={(orderId) => {
              setActiveOrderId(orderId);
              navigate('order-confirmation');
            }}
          />
        )}

        {route === 'admin' && (
          <AdminDashboardView
            user={user}
            onSignIn={handleSignIn}
            onNotify={notify}
            onCatalogUpdated={() => {
              void loadStores();
              void loadCatalog(selectedStoreId, true);
            }}
          />
        )}

        {route === 'ai-ops' && (
          <AiOpsView user={user} onSignIn={handleSignIn} onNotify={notify} />
        )}
      </main>

      <footer className="border-t divider-hairline bg-white mt-20">
        <div className="max-w-[1280px] mx-auto px-6 lg:px-8 py-12 grid grid-cols-2 md:grid-cols-4 gap-8 text-sm">
          <div className="col-span-2 md:col-span-1 space-y-2.5">
            <p className="font-display text-lg font-bold tracking-[-0.02em] text-[#0b1220]">
              Blinkut
            </p>
            <p className="text-xs text-slate-500 leading-relaxed max-w-xs">
              Zero-oversell flash-sale infrastructure across 500 dark stores with atomic holds and
              signed settlement.
            </p>
          </div>

          <div className="space-y-2.5">
            <p className="text-xs font-semibold text-[#0b1220]">Platform</p>
            <div className="flex flex-col gap-2 text-xs text-slate-500">
              <button type="button" onClick={() => navigate('catalog')} className="text-left hover:text-[#0b1220] cursor-pointer">
                Storefront Catalog
              </button>
              <button type="button" onClick={() => navigate('waiting-room')} className="text-left hover:text-[#0b1220] cursor-pointer">
                Waiting Room
              </button>
              <button type="button" onClick={() => navigate('orders')} className="text-left hover:text-[#0b1220] cursor-pointer">
                Order History
              </button>
            </div>
          </div>

          <div className="space-y-2.5">
            <p className="text-xs font-semibold text-[#0b1220]">Operations</p>
            <div className="flex flex-col gap-2 text-xs text-slate-500">
              <button type="button" onClick={() => navigate('admin')} className="text-left hover:text-[#0b1220] cursor-pointer">
                Admin & Restock
              </button>
              <button type="button" onClick={() => navigate('ai-ops')} className="text-left hover:text-[#0b1220] cursor-pointer">
                AI Ops Copilot
              </button>
              <a href="/api/openapi.json" target="_blank" rel="noreferrer" className="hover:text-[#0b1220]">
                OpenAPI Specification
              </a>
            </div>
          </div>

          <div className="space-y-2.5">
            <p className="text-xs font-semibold text-[#0b1220]">Account & Health</p>
            <div className="flex flex-col gap-2 text-xs text-slate-500">
              <a href="/metrics" target="_blank" rel="noreferrer" className="hover:text-[#0b1220]">
                Prometheus Metrics
              </a>
              <a href="/healthz" target="_blank" rel="noreferrer" className="hover:text-[#0b1220]">
                Liveness Check
              </a>
              {user && auth.currentUser ? (
                <button
                  type="button"
                  onClick={handleSignOut}
                  className="text-left font-medium text-slate-700 hover:text-[#0b1220] cursor-pointer"
                >
                  Sign out ({user.email.split('@')[0]})
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleSignIn}
                  className="text-left font-medium text-slate-600 hover:text-[#0b1220] cursor-pointer"
                >
                  Optional: Link Google Account
                </button>
              )}
            </div>
          </div>
        </div>
        <div className="border-t divider-hairline">
          <div className="max-w-[1280px] mx-auto px-6 lg:px-8 py-4 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
            <span>Blinkut Flash Sale</span>
            <span>PostgreSQL Atomic Inventory · Signed Webhooks · CQRS Read Model</span>
          </div>
        </div>
      </footer>
    </div>
  );
}

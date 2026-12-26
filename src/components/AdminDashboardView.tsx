import { useEffect, useState } from 'react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { RefreshCw, RotateCcw } from 'lucide-react';
import type { AuthUser, MetricsSnapshot } from '../types.ts';
import { formatShortTime } from '../lib/api.ts';
import { authFetch } from '../lib/firebase.ts';

interface OverviewPayload {
  stores: number;
  products: number;
  inventory: {
    initialTotal: number;
    availableTotal: number;
    reservedTotal: number;
    confirmedTotal: number;
    negativeRows: number;
  };
  ordersCount: number;
  outboxPending: number;
  dlqActive: number;
  chaos: {
    paymentFailureRate: number;
    inventorySlowMs: number;
    brokerOutage: boolean;
    redisOutage: boolean;
  };
  metrics: MetricsSnapshot;
}

interface InventoryRow {
  storeId: string;
  productId: string;
  sku: string;
  name: string;
  category: string;
  initialStock: number;
  availableStock: number;
  reservedStock: number;
  confirmedStock: number;
  version: number;
}

interface AuditRow {
  id: string;
  storeId: string;
  productId: string;
  action: string;
  deltaAvailable: number;
  availableAfter: number;
  reservedAfter: number;
  confirmedAfter: number;
  actor: string;
  createdAt: string;
}

interface OutboxRow {
  eventId: string;
  eventType: string;
  partitionKey: string;
  status: string;
  attempts: number;
  occurredAt: string;
}

interface DlqRow {
  id: string;
  originalEventId: string;
  eventType: string;
  consumerGroup: string;
  errorReason: string;
  replayedAt: string | null;
}

interface RestockSuggestion {
  storeId: string;
  productId: string;
  sku: string;
  name: string;
  category: string;
  initialStock: number;
  availableStock: number;
  reservedStock: number;
  confirmedStock: number;
  demandUnits: number;
  sellThroughPct: number;
  estHoursCover: number;
  riskLevel: 'CRITICAL' | 'LOW' | 'HEALTHY';
  recommendedRestockUnits: number;
}

interface RestockPayload {
  storeId: string;
  summary: {
    criticalCount: number;
    lowCount: number;
    totalRecommendedUnits: number;
    skuCount: number;
  };
  suggestions: RestockSuggestion[];
}

interface StressResult {
  initialStock: number;
  concurrentRequests: number;
  succeeded: number;
  rejectedOutOfStock: number;
  otherErrors: number;
  finalAvailableStock: number;
  finalReservedStock: number;
  oversellCount: number;
  durationMs: number;
  throughputRps: number;
}

interface AdminDashboardViewProps {
  user: AuthUser | null;
  onSignIn: () => void;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
  onCatalogUpdated: () => void;
}

export function AdminDashboardView({
  user,
  onSignIn,
  onNotify,
  onCatalogUpdated,
}: AdminDashboardViewProps) {
  const [tab, setTab] = useState<'overview' | 'restock' | 'inventory' | 'outbox' | 'chaos'>(
    'overview',
  );
  const [overview, setOverview] = useState<OverviewPayload | null>(null);
  const [rows, setRows] = useState<InventoryRow[]>([]);
  const [restock, setRestock] = useState<RestockPayload | null>(null);
  const [auditLogs, setAuditLogs] = useState<AuditRow[]>([]);
  const [outbox, setOutbox] = useState<OutboxRow[]>([]);
  const [dlq, setDlq] = useState<DlqRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [stressResult, setStressResult] = useState<StressResult | null>(null);

  const canMutate = user?.role === 'admin' || user?.role === 'ops';

  const loadAll = async () => {
    setLoading(true);
    try {
      const [ovRes, invRes, rsRes, audRes, obRes] = await Promise.all([
        fetch('/api/admin/overview'),
        fetch('/api/admin/inventory?storeId=store-1'),
        fetch('/api/admin/restock-suggestions?storeId=store-1'),
        fetch('/api/admin/audit-logs'),
        fetch('/api/admin/outbox'),
      ]);
      if (ovRes.ok) setOverview(await ovRes.json());
      if (invRes.ok) {
        const j = await invRes.json();
        setRows(j.rows ?? []);
      }
      if (rsRes.ok) {
        setRestock(await rsRes.json());
      }
      if (audRes.ok) {
        const j = await audRes.json();
        setAuditLogs(j.logs ?? []);
      }
      if (obRes.ok) {
        const j = await obRes.json();
        setOutbox(j.events ?? []);
        setDlq(j.dlq ?? []);
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadAll();
  }, []);

  const runAdminAction = async (label: string, url: string, body?: Record<string, unknown>) => {
    if (!canMutate) {
      onNotify('Sign in with an admin account to run operational mutations.', 'error');
      return;
    }
    setBusyAction(label);
    try {
      const res = await authFetch(url, {
        method: 'POST',
        body: body ? JSON.stringify(body) : JSON.stringify({}),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        onNotify(json.error || `${label} failed`, 'error');
        return;
      }
      if (label === 'stress') {
        setStressResult(json as StressResult);
        onNotify(
          `Concurrency test complete: ${json.succeeded}/${json.initialStock} reserved, oversell=${json.oversellCount}.`,
          json.oversellCount === 0 ? 'success' : 'error',
        );
      } else {
        onNotify(`${label} completed.`, 'success');
      }
      await loadAll();
      if (label === 'Seed 500 Stores') onCatalogUpdated();
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div className="max-w-[1280px] mx-auto px-6 lg:px-8 py-10 lg:py-12 space-y-8">
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 border-b divider-hairline pb-6">
        <div className="space-y-1.5">
          <p className="text-xs font-medium text-slate-500">Operations Console</p>
          <h1 className="font-display text-3xl sm:text-4xl font-bold text-[#0b1220] tracking-[-0.03em]">
            Inventory, Restock & Reliability
          </h1>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {!user && (
            <button
              type="button"
              onClick={onSignIn}
              className="px-4 py-2 text-xs font-semibold text-white bg-emerald-800 hover:bg-emerald-900 rounded-lg cursor-pointer"
            >
              Sign in for Admin Actions
            </button>
          )}
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={() =>
              runAdminAction('Seed 500 Stores', '/api/admin/seed', { resetStock: false })
            }
            className="px-4 py-2 text-xs font-semibold text-[#0b1220] bg-white surface-hairline hover:bg-slate-50 rounded-lg cursor-pointer disabled:opacity-50"
          >
            {busyAction === 'Seed 500 Stores' ? 'Seeding...' : 'Seed 500 Stores'}
          </button>
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={() =>
              runAdminAction('stress', '/api/admin/concurrency-test', {
                concurrency: 80,
                stock: 15,
              })
            }
            className="px-4 py-2 text-xs font-semibold text-white bg-[#0b1220] hover:bg-emerald-900 rounded-lg cursor-pointer disabled:opacity-50"
          >
            {busyAction === 'stress' ? 'Testing...' : 'Run Zero-Oversell Test'}
          </button>
          <button
            type="button"
            onClick={loadAll}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white surface-hairline hover:bg-slate-50 rounded-lg cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      <div className="flex items-center gap-1 p-1 bg-slate-200/60 rounded-xl w-fit overflow-x-auto max-w-full">
        {(
          [
            ['overview', 'Metrics & Stress Test'],
            ['restock', 'Restock Intelligence'],
            ['inventory', 'Inventory & Audit'],
            ['outbox', 'Outbox & DLQ'],
            ['chaos', 'Failure Controls'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              tab === id ? 'bg-white text-[#0b1220] shadow-xs' : 'text-slate-600 hover:text-[#0b1220]'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-5 border-t border-b divider-hairline py-6 gap-6">
        <div>
          <p className="text-xs text-slate-500">Dark Stores / SKUs</p>
          <p className="font-mono text-xl font-semibold text-[#0b1220] tabular-nums mt-1">
            {overview?.stores ?? 0} / {overview?.products ?? 0}
          </p>
        </div>
        <div>
          <p className="text-xs text-slate-500">Available / Initial</p>
          <p className="font-mono text-xl font-semibold text-[#0b1220] tabular-nums mt-1">
            {(overview?.inventory.availableTotal ?? 0).toLocaleString()} /{' '}
            {(overview?.inventory.initialTotal ?? 0).toLocaleString()}
          </p>
        </div>
        <div>
          <p className="text-xs text-slate-500">Reserved / Confirmed</p>
          <p className="font-mono text-xl font-semibold text-emerald-800 tabular-nums mt-1">
            {overview?.inventory.reservedTotal ?? 0} / {overview?.inventory.confirmedTotal ?? 0}
          </p>
        </div>
        <div>
          <p className="text-xs text-slate-500">Negative Stock Rows</p>
          <p
            className={`font-mono text-xl font-semibold tabular-nums mt-1 ${
              (overview?.inventory.negativeRows ?? 0) > 0 ? 'text-red-700' : 'text-emerald-800'
            }`}
          >
            {overview?.inventory.negativeRows ?? 0}
          </p>
        </div>
        <div>
          <p className="text-xs text-slate-500">Outbox / DLQ</p>
          <p className="font-mono text-xl font-semibold text-[#0b1220] tabular-nums mt-1">
            {overview?.outboxPending ?? 0} / {overview?.dlqActive ?? 0}
          </p>
        </div>
      </div>

      {stressResult && (
        <div className="bg-white surface-hairline rounded-2xl p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <h2 className="font-display text-lg font-semibold text-[#0b1220]">
              Latest Live Concurrency Verification (PostgreSQL Atomic Update)
            </h2>
            <span
              className={`font-mono text-sm font-semibold ${
                stressResult.oversellCount === 0 ? 'text-emerald-800' : 'text-red-700'
              }`}
            >
              Oversell Count: {stressResult.oversellCount}
            </span>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-5 gap-4 text-sm pt-3 border-t divider-hairline">
            <div>
              <p className="text-xs text-slate-500">Concurrent Requests</p>
              <p className="font-mono font-semibold tabular-nums">{stressResult.concurrentRequests}</p>
            </div>
            <div>
              <p className="text-xs text-slate-500">Succeeded / Stock</p>
              <p className="font-mono font-semibold tabular-nums">
                {stressResult.succeeded} / {stressResult.initialStock}
              </p>
            </div>
            <div>
              <p className="text-xs text-slate-500">Rejected (409)</p>
              <p className="font-mono font-semibold tabular-nums">{stressResult.rejectedOutOfStock}</p>
            </div>
            <div>
              <p className="text-xs text-slate-500">Final Available</p>
              <p className="font-mono font-semibold tabular-nums">{stressResult.finalAvailableStock}</p>
            </div>
            <div>
              <p className="text-xs text-slate-500">Duration / Rate</p>
              <p className="font-mono font-semibold tabular-nums">
                {stressResult.durationMs}ms ({stressResult.throughputRps} rps)
              </p>
            </div>
          </div>
        </div>
      )}

      {tab === 'overview' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8">
          <div className="lg:col-span-8 bg-white surface-hairline rounded-2xl p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="font-display text-base font-semibold text-[#0b1220]">
                Request Rate & Error Timeline
              </h2>
              <span className="font-mono text-xs text-slate-500 tabular-nums">
                p95: {overview?.metrics.red.p95Ms ?? 0}ms · Err:{' '}
                {overview?.metrics.red.errorRatePct ?? 0}%
              </span>
            </div>
            <div className="h-64 w-full">
              {overview?.metrics.timeSeries && overview.metrics.timeSeries.length > 0 ? (
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={overview.metrics.timeSeries}>
                    <CartesianGrid strokeDasharray="3 3" stroke="rgba(15,23,42,0.06)" vertical={false} />
                    <XAxis dataKey="minuteLabel" tick={{ fontSize: 11, fill: '#64748b' }} axisLine={false} tickLine={false} />
                    <YAxis tick={{ fontSize: 11, fill: '#64748b' }} axisLine={false} tickLine={false} />
                    <Tooltip
                      contentStyle={{
                        borderRadius: '10px',
                        border: '1px solid rgba(15,23,42,0.1)',
                        fontSize: '12px',
                      }}
                    />
                    <Area
                      type="monotone"
                      dataKey="requests"
                      stroke="#065f46"
                      strokeWidth={2}
                      fill="#d1fae5"
                      fillOpacity={0.55}
                      name="Requests"
                    />
                    <Area
                      type="monotone"
                      dataKey="errors"
                      stroke="#b91c1c"
                      strokeWidth={2}
                      fill="#fee2e2"
                      fillOpacity={0.65}
                      name="Errors"
                    />
                  </AreaChart>
                </ResponsiveContainer>
              ) : (
                <div className="h-full flex items-center justify-center text-sm text-slate-500">
                  No HTTP traffic recorded yet. Browse products or run the concurrency test.
                </div>
              )}
            </div>
          </div>

          <div className="lg:col-span-4 bg-white surface-hairline rounded-2xl p-6 space-y-4">
            <h2 className="font-display text-base font-semibold text-[#0b1220]">Domain Counters</h2>
            <dl className="divide-y divide-slate-100 text-sm">
              {[
                ['Reservations Created', overview?.metrics.counters.reservationsTotal ?? 0],
                ['Rejected (Out of Stock)', overview?.metrics.counters.reservationsRejectedStock ?? 0],
                ['Rate Limited (429)', overview?.metrics.counters.reservationsRateLimited ?? 0],
                ['Expired Reservations', overview?.metrics.counters.reservationsExpired ?? 0],
                ['Orders Confirmed', overview?.metrics.counters.checkoutsConfirmed ?? 0],
                ['Duplicate Webhooks Ignored', overview?.metrics.counters.paymentWebhooksDuplicate ?? 0],
                ['Catalog Cache Hit Rate', `${overview?.metrics.cacheHitRatePct ?? 0}%`],
              ].map(([label, val]) => (
                <div key={String(label)} className="flex items-center justify-between py-2.5">
                  <dt className="text-slate-600">{label}</dt>
                  <dd className="font-mono font-semibold text-[#0b1220] tabular-nums">{val}</dd>
                </div>
              ))}
            </dl>
          </div>
        </div>
      )}

      {tab === 'restock' && (
        <div className="space-y-8">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            <div className="bg-white surface-hairline rounded-2xl p-6">
              <p className="text-xs text-slate-500">Critical Stockout Risk</p>
              <p className="font-mono text-3xl font-semibold text-red-700 tabular-nums mt-1.5">
                {restock?.summary.criticalCount ?? 0}
              </p>
              <p className="text-xs text-slate-500 mt-1">SKUs at or below 15% of initial stock</p>
            </div>
            <div className="bg-white surface-hairline rounded-2xl p-6">
              <p className="text-xs text-slate-500">Low Buffer Watchlist</p>
              <p className="font-mono text-3xl font-semibold text-amber-700 tabular-nums mt-1.5">
                {restock?.summary.lowCount ?? 0}
              </p>
              <p className="text-xs text-slate-500 mt-1">SKUs above 60% sell-through velocity</p>
            </div>
            <div className="bg-white surface-hairline rounded-2xl p-6">
              <p className="text-xs text-slate-500">Recommended Replenishment</p>
              <p className="font-mono text-3xl font-semibold text-emerald-800 tabular-nums mt-1.5">
                {(restock?.summary.totalRecommendedUnits ?? 0).toLocaleString()} units
              </p>
              <p className="text-xs text-slate-500 mt-1">Calculated from live audit velocity</p>
            </div>
          </div>

          <div className="bg-white surface-hairline rounded-2xl p-6 space-y-4">
            <h2 className="font-display text-base font-semibold text-[#0b1220]">
              Available Stock vs. Demand Velocity (store-1)
            </h2>
            <div className="h-64 w-full">
              {restock && restock.suggestions.length > 0 ? (
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={restock.suggestions.slice(0, 10)}>
                    <CartesianGrid strokeDasharray="3 3" stroke="rgba(15,23,42,0.06)" vertical={false} />
                    <XAxis dataKey="sku" tick={{ fontSize: 10, fill: '#64748b' }} axisLine={false} tickLine={false} />
                    <YAxis tick={{ fontSize: 11, fill: '#64748b' }} axisLine={false} tickLine={false} />
                    <Tooltip
                      contentStyle={{
                        borderRadius: '10px',
                        border: '1px solid rgba(15,23,42,0.1)',
                        fontSize: '12px',
                      }}
                    />
                    <Bar dataKey="availableStock" fill="#065f46" radius={[4, 4, 0, 0]} name="Available" />
                    <Bar dataKey="demandUnits" fill="#0b1220" radius={[4, 4, 0, 0]} name="Demand Units" />
                  </BarChart>
                </ResponsiveContainer>
              ) : (
                <div className="h-full flex items-center justify-center text-sm text-slate-500">
                  No restock telemetry loaded yet.
                </div>
              )}
            </div>
          </div>

          <div className="bg-white surface-hairline rounded-2xl overflow-x-auto">
            <table className="w-full text-sm text-left">
              <thead className="border-b divider-hairline bg-slate-50/70 text-xs text-slate-500">
                <tr>
                  <th className="px-5 py-3 font-medium">Product</th>
                  <th className="px-4 py-3 font-medium">Risk</th>
                  <th className="px-4 py-3 font-medium text-right">Available</th>
                  <th className="px-4 py-3 font-medium text-right">Demand</th>
                  <th className="px-4 py-3 font-medium text-right">Sell-Through</th>
                  <th className="px-4 py-3 font-medium text-right">Est. Cover</th>
                  <th className="px-5 py-3 font-medium text-right">Order Suggestion</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {(restock?.suggestions ?? []).map((s) => (
                  <tr key={s.productId} className="hover:bg-slate-50/70">
                    <td className="px-5 py-3">
                      <p className="font-medium text-[#0b1220]">{s.name}</p>
                      <p className="font-mono text-xs text-slate-400">{s.sku}</p>
                    </td>
                    <td
                      className={`px-4 py-3 font-mono text-xs font-semibold ${
                        s.riskLevel === 'CRITICAL'
                          ? 'text-red-700'
                          : s.riskLevel === 'LOW'
                            ? 'text-amber-700'
                            : 'text-emerald-800'
                      }`}
                    >
                      {s.riskLevel}
                    </td>
                    <td className="px-4 py-3 font-mono text-right tabular-nums">
                      {s.availableStock}
                    </td>
                    <td className="px-4 py-3 font-mono text-right tabular-nums">{s.demandUnits}</td>
                    <td className="px-4 py-3 font-mono text-right tabular-nums">
                      {s.sellThroughPct}%
                    </td>
                    <td className="px-4 py-3 font-mono text-right tabular-nums text-slate-600">
                      {s.estHoursCover}h
                    </td>
                    <td className="px-5 py-3 font-mono text-right tabular-nums font-semibold text-[#0b1220]">
                      {s.recommendedRestockUnits > 0 ? `+${s.recommendedRestockUnits}` : 'Optimal'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'inventory' && (
        <div className="space-y-8">
          <div className="bg-white surface-hairline rounded-2xl overflow-x-auto">
            <table className="w-full text-sm text-left">
              <thead className="border-b divider-hairline bg-slate-50/70 text-xs text-slate-500">
                <tr>
                  <th className="px-5 py-3 font-medium">Product</th>
                  <th className="px-4 py-3 font-medium">SKU</th>
                  <th className="px-4 py-3 font-medium text-right">Initial</th>
                  <th className="px-4 py-3 font-medium text-right">Available</th>
                  <th className="px-4 py-3 font-medium text-right">Reserved</th>
                  <th className="px-4 py-3 font-medium text-right">Confirmed</th>
                  <th className="px-5 py-3 font-medium text-right">Version</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {rows.map((r) => (
                  <tr key={r.productId} className="hover:bg-slate-50/70">
                    <td className="px-5 py-3 font-medium text-[#0b1220]">{r.name}</td>
                    <td className="px-4 py-3 font-mono text-xs text-slate-500">{r.sku}</td>
                    <td className="px-4 py-3 font-mono text-right tabular-nums">{r.initialStock}</td>
                    <td className="px-4 py-3 font-mono text-right tabular-nums font-semibold">
                      {r.availableStock}
                    </td>
                    <td className="px-4 py-3 font-mono text-right tabular-nums text-amber-700">
                      {r.reservedStock}
                    </td>
                    <td className="px-4 py-3 font-mono text-right tabular-nums text-emerald-800">
                      {r.confirmedStock}
                    </td>
                    <td className="px-5 py-3 font-mono text-right tabular-nums text-slate-500">
                      v{r.version}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="bg-white surface-hairline rounded-2xl overflow-x-auto">
            <div className="flex items-center justify-between px-5 py-4 border-b divider-hairline">
              <h3 className="font-display text-sm font-semibold text-[#0b1220]">
                Recent Inventory Audit Log
              </h3>
              <button
                type="button"
                onClick={() => runAdminAction('Expire Stale Holds', '/api/admin/expire-stale')}
                className="text-xs font-medium text-emerald-800 hover:underline cursor-pointer"
              >
                Run expiration sweep
              </button>
            </div>
            <table className="w-full text-xs text-left">
              <thead className="bg-slate-50/70 text-slate-500 border-b divider-hairline">
                <tr>
                  <th className="px-5 py-2.5 font-medium">Time</th>
                  <th className="px-4 py-2.5 font-medium">Action</th>
                  <th className="px-4 py-2.5 font-medium">Pair</th>
                  <th className="px-4 py-2.5 font-medium text-right">Delta Avail</th>
                  <th className="px-4 py-2.5 font-medium text-right">After (A/R/C)</th>
                  <th className="px-5 py-2.5 font-medium">Actor</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {auditLogs.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-6 text-center text-slate-500">
                      No inventory mutations recorded yet.
                    </td>
                  </tr>
                ) : (
                  auditLogs.slice(0, 15).map((a) => (
                    <tr key={a.id}>
                      <td className="px-5 py-2.5 font-mono tabular-nums text-slate-500">
                        {formatShortTime(a.createdAt)}
                      </td>
                      <td className="px-4 py-2.5 font-semibold text-[#0b1220]">{a.action}</td>
                      <td className="px-4 py-2.5 font-mono text-slate-600">
                        {a.storeId}:{a.productId}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-right tabular-nums">
                        {a.deltaAvailable > 0 ? `+${a.deltaAvailable}` : a.deltaAvailable}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-right tabular-nums">
                        {a.availableAfter}/{a.reservedAfter}/{a.confirmedAfter}
                      </td>
                      <td className="px-5 py-2.5 text-slate-600">{a.actor}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'outbox' && (
        <div className="space-y-6">
          <div className="flex flex-wrap gap-3">
            <button
              type="button"
              onClick={() => runAdminAction('Relay Outbox', '/api/admin/relay-outbox')}
              className="px-4 py-2 text-xs font-semibold text-white bg-emerald-800 hover:bg-emerald-900 rounded-lg cursor-pointer"
            >
              Relay Pending Outbox
            </button>
            <button
              type="button"
              onClick={() => runAdminAction('Replay Historical Events', '/api/admin/replay-events')}
              className="px-4 py-2 text-xs font-semibold text-white bg-[#0b1220] hover:bg-slate-800 rounded-lg cursor-pointer"
            >
              Replay Historical Events
            </button>
            <button
              type="button"
              onClick={() =>
                runAdminAction('Rebuild Catalog Read Model', '/api/admin/rebuild-catalog')
              }
              className="px-4 py-2 text-xs font-semibold text-[#0b1220] bg-white surface-hairline hover:bg-slate-50 rounded-lg cursor-pointer"
            >
              Rebuild Catalog Read Model
            </button>
          </div>

          <div className="bg-white surface-hairline rounded-2xl overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="bg-slate-50/70 text-slate-500 border-b divider-hairline">
                <tr>
                  <th className="px-5 py-3 font-medium">Event Type</th>
                  <th className="px-4 py-3 font-medium">Partition Key</th>
                  <th className="px-4 py-3 font-medium">Status</th>
                  <th className="px-4 py-3 font-medium text-right">Attempts</th>
                  <th className="px-5 py-3 font-medium text-right">Occurred</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {outbox.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-4 py-6 text-center text-slate-500">
                      No outbox events recorded yet.
                    </td>
                  </tr>
                ) : (
                  outbox.slice(0, 20).map((e) => (
                    <tr key={e.eventId}>
                      <td className="px-5 py-2.5 font-semibold text-[#0b1220]">{e.eventType}</td>
                      <td className="px-4 py-2.5 font-mono text-slate-600">{e.partitionKey}</td>
                      <td
                        className={`px-4 py-2.5 font-mono font-medium ${
                          e.status === 'PUBLISHED' ? 'text-emerald-800' : 'text-amber-700'
                        }`}
                      >
                        {e.status}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-right tabular-nums">{e.attempts}</td>
                      <td className="px-5 py-2.5 font-mono text-right tabular-nums text-slate-500">
                        {formatShortTime(e.occurredAt)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          {dlq.length > 0 && (
            <div className="bg-white surface-hairline rounded-2xl p-5 space-y-3">
              <h3 className="font-display text-sm font-semibold text-[#0b1220]">
                Dead-Letter Queue
              </h3>
              <div className="divide-y divide-slate-100">
                {dlq.map((d) => (
                  <div key={d.id} className="py-3 flex items-center justify-between gap-4 text-xs">
                    <div>
                      <p className="font-semibold text-[#0b1220]">
                        {d.eventType} ({d.consumerGroup})
                      </p>
                      <p className="text-slate-500">{d.errorReason}</p>
                    </div>
                    {!d.replayedAt && (
                      <button
                        type="button"
                        onClick={() => runAdminAction('Replay DLQ', `/api/admin/dlq/${d.id}/replay`)}
                        className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-emerald-800 border border-emerald-200 rounded-lg cursor-pointer"
                      >
                        <RotateCcw className="w-3 h-3" />
                        Replay
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {tab === 'chaos' && overview && (
        <div className="bg-white surface-hairline rounded-2xl p-6 sm:p-8 space-y-6 max-w-2xl">
          <div>
            <h2 className="font-display text-lg font-semibold text-[#0b1220]">
              Controlled Failure Injection
            </h2>
            <p className="text-sm text-slate-500 mt-1">
              Test resilience during broker outages, cache loss, slow inventory reads, and ambiguous
              payment timeouts.
            </p>
          </div>
          <div className="divide-y divide-slate-100 text-sm">
            <label className="flex items-center justify-between py-4 cursor-pointer">
              <div>
                <p className="font-medium text-[#0b1220]">Broker Outage (Pause Outbox Relay)</p>
                <p className="text-xs text-slate-500">
                  Events stay safely durable in PostgreSQL outbox_events until recovered.
                </p>
              </div>
              <input
                type="checkbox"
                checked={overview.chaos.brokerOutage}
                onChange={(e) =>
                  runAdminAction('Update Chaos', '/api/admin/chaos', {
                    brokerOutage: e.target.checked,
                  })
                }
                className="w-4 h-4 accent-emerald-800"
              />
            </label>
            <label className="flex items-center justify-between py-4 cursor-pointer">
              <div>
                <p className="font-medium text-[#0b1220]">Redis / Cache Outage</p>
                <p className="text-xs text-slate-500">
                  Catalog falls back to PostgreSQL read model without breaking inventory correctness.
                </p>
              </div>
              <input
                type="checkbox"
                checked={overview.chaos.redisOutage}
                onChange={(e) =>
                  runAdminAction('Update Chaos', '/api/admin/chaos', {
                    redisOutage: e.target.checked,
                  })
                }
                className="w-4 h-4 accent-emerald-800"
              />
            </label>
            <div className="flex items-center justify-between py-4 gap-4">
              <div>
                <p className="font-medium text-[#0b1220]">Inventory Read Latency Simulation</p>
                <p className="text-xs text-slate-500">
                  Add artificial delay (ms) to catalog DB reads.
                </p>
              </div>
              <select
                value={overview.chaos.inventorySlowMs}
                onChange={(e) =>
                  runAdminAction('Update Chaos', '/api/admin/chaos', {
                    inventorySlowMs: Number(e.target.value),
                  })
                }
                className="px-3 py-1.5 text-xs bg-slate-50 surface-hairline rounded-lg"
              >
                <option value={0}>0ms (Normal)</option>
                <option value={400}>400ms (Slow)</option>
                <option value={1500}>1500ms (Degraded)</option>
              </select>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

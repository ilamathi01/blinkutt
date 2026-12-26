import { useEffect, useState } from 'react';
import { Clock, ShieldAlert } from 'lucide-react';
import { authFetch } from '../lib/firebase.ts';

interface WaitingRoomStats {
  queued: number;
  admitted: number;
  capacity: number;
  estimatedWaitSec: number;
  rateLimitRps: number;
  rateLimitBurst: number;
  circuitState: string;
  cacheEntries: number;
}

interface Ticket {
  ticketId: string;
  storeId: string;
  position: number;
  status: 'QUEUED' | 'ADMITTED' | 'EXPIRED';
  expiresAtMs: number;
}

interface WaitingRoomViewProps {
  storeId: string;
  onEnterCatalog: () => void;
}

export function WaitingRoomView({ storeId, onEnterCatalog }: WaitingRoomViewProps) {
  const [stats, setStats] = useState<WaitingRoomStats | null>(null);
  const [ticket, setTicket] = useState<Ticket | null>(null);
  const [joining, setJoining] = useState(false);

  const fetchStats = async () => {
    const res = await fetch('/api/waiting-room/stats');
    if (res.ok) setStats(await res.json());
  };

  useEffect(() => {
    void fetchStats();
    const id = setInterval(() => {
      void fetchStats();
      if (ticket?.ticketId && ticket.status === 'QUEUED') {
        void fetch(`/api/waiting-room/${encodeURIComponent(ticket.ticketId)}`)
          .then((r) => (r.ok ? r.json() : null))
          .then((json) => {
            if (json?.ticket) setTicket(json.ticket);
            if (json?.stats) setStats(json.stats);
          });
      }
    }, 2500);
    return () => clearInterval(id);
  }, [ticket?.ticketId, ticket?.status]);

  const joinQueue = async () => {
    setJoining(true);
    try {
      const res = await authFetch('/api/waiting-room/join', {
        method: 'POST',
        body: JSON.stringify({ store_id: storeId }),
      });
      if (res.ok) {
        const json = await res.json();
        setTicket(json.ticket);
        setStats(json.stats);
      }
    } finally {
      setJoining(false);
    }
  };

  return (
    <div className="max-w-[1000px] mx-auto px-6 lg:px-8 py-12 space-y-10">
      <div className="space-y-2">
        <p className="text-xs font-medium text-slate-500">Traffic Shaping & Spike Protection</p>
        <h1 className="font-display text-3xl font-bold text-slate-900 tracking-tight">
          Flash-Sale Waiting Room
        </h1>
        <p className="text-sm text-slate-600 max-w-2xl">
          During 8 PM festival spikes, Blinkut meters checkout traffic using a distributed
          token-bucket limiter and admission queue so database locks never saturate.
        </p>
      </div>

      <div className="bg-white border border-slate-200 rounded-2xl p-8 space-y-6">
        {!ticket ? (
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-6">
            <div className="space-y-1">
              <h2 className="font-display text-xl font-semibold text-slate-900">
                Request an admission ticket for {storeId}
              </h2>
              <p className="text-sm text-slate-500">
                Fair FIFO admission protects checkout throughput while keeping catalog browsing
                online.
              </p>
            </div>
            <button
              type="button"
              disabled={joining}
              onClick={joinQueue}
              className="px-6 py-3 text-sm font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              {joining ? 'Joining queue...' : 'Join Waiting Room'}
            </button>
          </div>
        ) : (
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-6">
            <div className="space-y-2">
              <p className="text-xs font-medium text-slate-500">
                Ticket <span className="font-mono text-slate-800">{ticket.ticketId}</span>
              </p>
              <h2 className="font-display text-2xl font-bold text-slate-900">
                {ticket.status === 'ADMITTED'
                  ? 'You are admitted to the drop'
                  : `Position #${ticket.position} in queue`}
              </h2>
              <p className="text-sm text-slate-600 flex items-center gap-2">
                <Clock className="w-4 h-4 text-slate-400" />
                {ticket.status === 'ADMITTED'
                  ? 'Reservations are open for your session.'
                  : 'Checking admission slot automatically every 2.5 seconds.'}
              </p>
            </div>
            <button
              type="button"
              onClick={onEnterCatalog}
              className="px-6 py-3 text-sm font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              Open Storefront
            </button>
          </div>
        )}
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 border-t border-b border-slate-200 py-6 gap-6">
        <div>
          <p className="text-xs text-slate-500">Queued Visitors</p>
          <p className="font-mono text-2xl font-semibold text-slate-900 tabular-nums mt-1">
            {stats?.queued ?? 0}
          </p>
        </div>
        <div>
          <p className="text-xs text-slate-500">Active Admitted</p>
          <p className="font-mono text-2xl font-semibold text-emerald-700 tabular-nums mt-1">
            {stats?.admitted ?? 0} / {stats?.capacity ?? 500}
          </p>
        </div>
        <div>
          <p className="text-xs text-slate-500">Token-Bucket Limit</p>
          <p className="font-mono text-2xl font-semibold text-slate-900 tabular-nums mt-1">
            {stats?.rateLimitRps ?? 120} rps
          </p>
        </div>
        <div>
          <p className="text-xs text-slate-500">Inventory Circuit</p>
          <p
            className={`font-mono text-lg font-semibold mt-1 flex items-center gap-1.5 ${
              stats?.circuitState === 'OPEN' ? 'text-red-700' : 'text-slate-900'
            }`}
          >
            {stats?.circuitState === 'OPEN' && <ShieldAlert className="w-4 h-4" />}
            {stats?.circuitState ?? 'CLOSED'}
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-8 pt-2">
        <div className="space-y-2">
          <h3 className="font-display text-base font-semibold text-slate-900">
            01. Graceful Catalog Degradation
          </h3>
          <p className="text-sm text-slate-600 leading-relaxed">
            Catalog reads run cache-aside over the CQRS projection table with a 12-second TTL.
            Even if inventory writes slow down, shoppers continue browsing without errors.
          </p>
        </div>
        <div className="space-y-2">
          <h3 className="font-display text-base font-semibold text-slate-900">
            02. Authoritative Reserve Validation
          </h3>
          <p className="text-sm text-slate-600 leading-relaxed">
            Burst traffic above the token bucket receives HTTP 429 with a Retry-After header.
            Requests that pass execute conditional updates directly against PostgreSQL.
          </p>
        </div>
      </div>
    </div>
  );
}

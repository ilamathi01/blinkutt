import { useEffect, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { Search } from 'lucide-react';
import type { AiOpsReport, AuthUser, MetricsSnapshot } from '../types.ts';
import { formatShortTime } from '../lib/api.ts';
import { authFetch } from '../lib/firebase.ts';

interface LogEntry {
  id: string;
  timestamp: string;
  level: string;
  service: string;
  correlationId: string;
  eventType: string;
  message: string;
}

interface AiOpsViewProps {
  user: AuthUser | null;
  onSignIn: () => void;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
}

const SAMPLE_PROMPTS = [
  'Why did checkout errors spike at 20:03?',
  'Is there any outbox backlog or dead-letter lag right now?',
  'What is our current p95 latency and catalog cache hit rate?',
];

export function AiOpsView({ user, onSignIn, onNotify }: AiOpsViewProps) {
  const [question, setQuestion] = useState(SAMPLE_PROMPTS[0]);
  const [report, setReport] = useState<AiOpsReport | null>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [metricsSnap, setMetricsSnap] = useState<MetricsSnapshot | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [injecting, setInjecting] = useState(false);

  const loadTelemetry = async () => {
    const [logsRes, metRes] = await Promise.all([
      fetch('/api/ai-ops/logs'),
      fetch('/api/metrics/snapshot'),
    ]);
    if (logsRes.ok) {
      const j = await logsRes.json();
      setLogs(j.logs ?? []);
    }
    if (metRes.ok) {
      setMetricsSnap(await metRes.json());
    }
  };

  useEffect(() => {
    void loadTelemetry();
  }, []);

  const handleInvestigate = async (e?: React.FormEvent, overrideQ?: string) => {
    e?.preventDefault();
    const q = (overrideQ ?? question).trim();
    if (!q) return;
    if (overrideQ) setQuestion(overrideQ);
    setAnalyzing(true);
    try {
      const res = await fetch('/api/ai-ops/investigate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: q }),
      });
      const json = await res.json();
      if (!res.ok) {
        onNotify(json.error || 'Analysis failed', 'error');
        return;
      }
      setReport(json as AiOpsReport);
      await loadTelemetry();
    } finally {
      setAnalyzing(false);
    }
  };

  const handleInjectIncident = async () => {
    if (!user || (user.role !== 'admin' && user.role !== 'ops')) {
      onNotify('Sign in as admin to inject a sample 20:03 incident into telemetry.', 'error');
      return;
    }
    setInjecting(true);
    try {
      const res = await authFetch('/api/ai-ops/inject-incident', { method: 'POST' });
      const json = await res.json();
      if (!res.ok) {
        onNotify(json.error || 'Failed to inject sample incident', 'error');
        return;
      }
      onNotify(
        `Recorded ${json.logsWritten} correlated incident logs (${json.correlationId}).`,
        'success',
      );
      await loadTelemetry();
    } finally {
      setInjecting(false);
    }
  };

  return (
    <div className="max-w-[1280px] mx-auto px-6 lg:px-8 py-10 lg:py-12 space-y-8">
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 border-b divider-hairline pb-6">
        <div className="space-y-1.5">
          <p className="text-xs font-medium text-slate-500">Observability & Incident Intelligence</p>
          <h1 className="font-display text-3xl sm:text-4xl font-bold text-[#0b1220] tracking-[-0.03em]">
            AI Ops Copilot
          </h1>
          <p className="text-sm text-slate-600 max-w-2xl">
            Inspects real structured JSON logs and Prometheus RED metrics before producing
            evidence-backed root-cause diagnostics with correlation IDs.
          </p>
        </div>

        <div className="flex flex-wrap gap-2">
          {!user && (
            <button
              type="button"
              onClick={onSignIn}
              className="px-4 py-2 text-xs font-semibold text-white bg-emerald-800 hover:bg-emerald-900 rounded-lg cursor-pointer"
            >
              Sign in for Admin Tools
            </button>
          )}
          <button
            type="button"
            disabled={injecting}
            onClick={handleInjectIncident}
            className="px-4 py-2 text-xs font-semibold text-[#0b1220] bg-white surface-hairline hover:bg-slate-50 rounded-lg cursor-pointer disabled:opacity-50"
          >
            {injecting ? 'Recording...' : 'Record Sample 20:03 Spike'}
          </button>
        </div>
      </div>

      <div className="space-y-3">
        <form onSubmit={handleInvestigate} className="flex flex-col sm:flex-row gap-3">
          <label className="relative flex-1">
            <Search className="w-4 h-4 text-slate-400 absolute left-4 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              placeholder="Ask about checkout errors, latency spikes, payment timeouts, or outbox lag"
              className="w-full pl-11 pr-4 py-3.5 text-sm bg-white surface-hairline rounded-xl text-[#0b1220] focus:outline-none focus:ring-2 focus:ring-emerald-800"
            />
          </label>
          <button
            type="submit"
            disabled={analyzing}
            className="px-7 py-3.5 text-sm font-semibold text-white bg-[#0b1220] hover:bg-emerald-900 rounded-xl transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
          >
            {analyzing ? 'Analyzing Telemetry...' : 'Investigate'}
          </button>
        </form>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="text-slate-400">Quick prompts:</span>
          {SAMPLE_PROMPTS.map((p) => (
            <button
              key={p}
              type="button"
              disabled={analyzing}
              onClick={() => void handleInvestigate(undefined, p)}
              className="px-3 py-1 text-slate-600 bg-white surface-hairline hover:text-[#0b1220] hover:bg-slate-50 rounded-lg transition-colors cursor-pointer disabled:opacity-50"
            >
              {p}
            </button>
          ))}
        </div>
      </div>

      {report && (
        <div className="bg-white surface-hairline rounded-2xl p-7 sm:p-8 space-y-6">
          <div className="flex flex-wrap items-start justify-between gap-4 border-b divider-hairline pb-5">
            <div className="space-y-1">
              <p className="text-xs text-slate-500">
                Incident Report · {report.evidenceFound ? 'Evidence verified' : 'Insufficient evidence'}
              </p>
              <h2 className="font-display text-xl sm:text-2xl font-bold text-[#0b1220] tracking-[-0.02em]">
                {report.summary}
              </h2>
            </div>
            <span className="font-mono text-xs text-slate-500">{report.poweredBy}</span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
            <div className="space-y-3">
              <h3 className="text-xs font-semibold text-slate-500">Root Cause Assessment</h3>
              <p className="text-sm text-slate-800 leading-relaxed">{report.rootCause}</p>
              {report.affectedServices.length > 0 && (
                <p className="text-xs text-slate-500 pt-1">
                  Affected services:{' '}
                  <span className="font-mono text-[#0b1220]">
                    {report.affectedServices.join(', ')}
                  </span>
                </p>
              )}
              {report.correlatedTraces.length > 0 && (
                <p className="text-xs text-slate-500">
                  Correlated IDs:{' '}
                  <span className="font-mono text-[#0b1220]">
                    {report.correlatedTraces.slice(0, 4).join(', ')}
                  </span>
                </p>
              )}
            </div>

            <div className="space-y-3">
              <h3 className="text-xs font-semibold text-slate-500">Recommended Actions</h3>
              <ul className="space-y-2 text-sm text-slate-700 list-disc pl-5">
                {report.recommendedActions.map((act, idx) => (
                  <li key={idx}>{act}</li>
                ))}
              </ul>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-6 gap-4 border-t divider-hairline pt-5 text-xs">
            <div>
              <p className="text-slate-500">Error Rate</p>
              <p className="font-mono text-base font-semibold tabular-nums mt-0.5 text-[#0b1220]">
                {report.metricsEvidence.errorRatePct}%
              </p>
            </div>
            <div>
              <p className="text-slate-500">p95 Latency</p>
              <p className="font-mono text-base font-semibold tabular-nums mt-0.5 text-[#0b1220]">
                {report.metricsEvidence.p95Ms}ms
              </p>
            </div>
            <div>
              <p className="text-slate-500">Checkout Fails</p>
              <p className="font-mono text-base font-semibold tabular-nums mt-0.5 text-[#0b1220]">
                {report.metricsEvidence.checkoutFailures}
              </p>
            </div>
            <div>
              <p className="text-slate-500">Payment Fails</p>
              <p className="font-mono text-base font-semibold tabular-nums mt-0.5 text-[#0b1220]">
                {report.metricsEvidence.paymentFailures}
              </p>
            </div>
            <div>
              <p className="text-slate-500">Outbox Backlog</p>
              <p className="font-mono text-base font-semibold tabular-nums mt-0.5 text-[#0b1220]">
                {report.metricsEvidence.outboxBacklog}
              </p>
            </div>
            <div>
              <p className="text-slate-500">DLQ Count</p>
              <p className="font-mono text-base font-semibold tabular-nums mt-0.5 text-[#0b1220]">
                {report.metricsEvidence.dlqCount}
              </p>
            </div>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8">
        <div className="lg:col-span-5 bg-white surface-hairline rounded-2xl p-6 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="font-display text-base font-semibold text-[#0b1220]">
              Checkout Error & Latency Window
            </h2>
            <span className="font-mono text-xs text-slate-400">per min</span>
          </div>
          <div className="h-64 w-full">
            {metricsSnap?.timeSeries && metricsSnap.timeSeries.length > 0 ? (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={metricsSnap.timeSeries}>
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
                  <Bar dataKey="checkoutErrors" fill="#b91c1c" radius={[4, 4, 0, 0]} name="Checkout Errors" />
                  <Bar dataKey="errors" fill="#d97706" radius={[4, 4, 0, 0]} name="HTTP 5xx" />
                </BarChart>
              </ResponsiveContainer>
            ) : (
              <div className="h-full flex items-center justify-center text-sm text-slate-500 text-center px-4">
                No time-series buckets yet. Record a sample 20:03 spike or send checkout traffic.
              </div>
            )}
          </div>
        </div>

        <div className="lg:col-span-7 bg-white surface-hairline rounded-2xl overflow-hidden">
          <div className="px-6 py-4 border-b divider-hairline flex items-center justify-between">
            <h2 className="font-display text-base font-semibold text-[#0b1220]">
              Correlated Structured Logs
            </h2>
            <span className="font-mono text-xs text-slate-500 tabular-nums">{logs.length} entries</span>
          </div>
          <div className="max-h-72 overflow-y-auto divide-y divide-slate-100">
            {logs.length === 0 ? (
              <p className="p-8 text-sm text-slate-500 text-center">No structured logs recorded yet.</p>
            ) : (
              logs.slice(0, 30).map((log) => (
                <div key={log.id} className="px-6 py-3.5 text-xs space-y-1 hover:bg-slate-50/70">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-slate-400 tabular-nums">
                      {formatShortTime(log.timestamp)}
                    </span>
                    <span
                      className={`font-mono font-semibold ${
                        log.level === 'ERROR'
                          ? 'text-red-700'
                          : log.level === 'WARN'
                            ? 'text-amber-700'
                            : 'text-emerald-800'
                      }`}
                    >
                      {log.level}
                    </span>
                    <span className="font-medium text-[#0b1220]">{log.service}</span>
                    <span className="text-slate-300">·</span>
                    <span className="font-mono text-slate-500">{log.eventType}</span>
                  </div>
                  <p className="text-slate-700 leading-relaxed">{log.message}</p>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

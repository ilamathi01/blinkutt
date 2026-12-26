const HISTOGRAM_BUCKETS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000];

interface RouteCounter {
  requests: number;
  errors: number;
  durationsMs: number[];
}

interface TimeBucket {
  minuteLabel: string;
  requests: number;
  errors: number;
  avgLatencyMs: number;
  totalLatencyMs: number;
  checkoutErrors: number;
  reservations: number;
}

class MetricsRegistry {
  private routeStats = new Map<string, RouteCounter>();
  private sagaDurationsMs: number[] = [];
  private timeSeries = new Map<string, TimeBucket>();

  public counters = {
    reservationsTotal: 0,
    reservationsRejectedStock: 0,
    reservationsRateLimited: 0,
    reservationsExpired: 0,
    reservationsReleased: 0,
    reservationsConfirmed: 0,
    checkoutsStarted: 0,
    checkoutsConfirmed: 0,
    checkoutsFailed: 0,
    paymentFailures: 0,
    paymentWebhooksReceived: 0,
    paymentWebhooksDuplicate: 0,
    paymentWebhooksInvalidSig: 0,
    catalogCacheHits: 0,
    catalogCacheMisses: 0,
    notificationsSent: 0,
    notificationsFailed: 0,
    outboxPublished: 0,
    dlqEnqueued: 0,
  };

  public gauges = {
    outboxBacklog: 0,
    consumerLag: 0,
    dlqCount: 0,
    waitingRoomLength: 0,
  };

  recordHttp(method: string, route: string, statusCode: number, durationMs: number): void {
    const key = `${method} ${route}`;
    let stat = this.routeStats.get(key);
    if (!stat) {
      stat = { requests: 0, errors: 0, durationsMs: [] };
      this.routeStats.set(key, stat);
    }
    stat.requests += 1;
    if (statusCode >= 500 || (route.includes('checkout') && statusCode >= 400 && statusCode !== 409)) {
      stat.errors += 1;
    }
    stat.durationsMs.push(durationMs);
    if (stat.durationsMs.length > 500) stat.durationsMs.shift();

    const now = new Date();
    const minuteLabel = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    let bucket = this.timeSeries.get(minuteLabel);
    if (!bucket) {
      bucket = {
        minuteLabel,
        requests: 0,
        errors: 0,
        avgLatencyMs: 0,
        totalLatencyMs: 0,
        checkoutErrors: 0,
        reservations: 0,
      };
      this.timeSeries.set(minuteLabel, bucket);
      if (this.timeSeries.size > 30) {
        const firstKey = this.timeSeries.keys().next().value;
        if (firstKey) this.timeSeries.delete(firstKey);
      }
    }
    bucket.requests += 1;
    bucket.totalLatencyMs += durationMs;
    bucket.avgLatencyMs = Number((bucket.totalLatencyMs / bucket.requests).toFixed(1));
    if (statusCode >= 500) bucket.errors += 1;
    if (route.includes('/checkout') && statusCode >= 400) bucket.checkoutErrors += 1;
    if (route.includes('/reserve') && statusCode < 300) bucket.reservations += 1;
  }

  recordIncidentPoint(minuteLabel: string, requests: number, errors: number, avgLatencyMs: number, checkoutErrors: number): void {
    this.timeSeries.set(minuteLabel, {
      minuteLabel,
      requests,
      errors,
      avgLatencyMs,
      totalLatencyMs: avgLatencyMs * requests,
      checkoutErrors,
      reservations: Math.max(0, Math.floor(requests * 0.4)),
    });
  }

  recordSagaDuration(ms: number): void {
    this.sagaDurationsMs.push(ms);
    if (this.sagaDurationsMs.length > 200) this.sagaDurationsMs.shift();
  }

  private percentile(arr: number[], p: number): number {
    if (arr.length === 0) return 0;
    const sorted = [...arr].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
    return Number(sorted[Math.max(0, idx)].toFixed(2));
  }

  getSnapshot() {
    let totalReq = 0;
    let totalErr = 0;
    const allDurations: number[] = [];

    const byRoute: Array<{
      route: string;
      requests: number;
      errors: number;
      p50Ms: number;
      p95Ms: number;
      p99Ms: number;
    }> = [];

    for (const [route, stat] of this.routeStats.entries()) {
      totalReq += stat.requests;
      totalErr += stat.errors;
      allDurations.push(...stat.durationsMs);
      byRoute.push({
        route,
        requests: stat.requests,
        errors: stat.errors,
        p50Ms: this.percentile(stat.durationsMs, 50),
        p95Ms: this.percentile(stat.durationsMs, 95),
        p99Ms: this.percentile(stat.durationsMs, 99),
      });
    }

    const totalCacheLookups = this.counters.catalogCacheHits + this.counters.catalogCacheMisses;
    const cacheHitRate = totalCacheLookups > 0 ? Number(((this.counters.catalogCacheHits / totalCacheLookups) * 100).toFixed(1)) : 0;

    return {
      timestamp: new Date().toISOString(),
      red: {
        totalRequests: totalReq,
        totalErrors: totalErr,
        errorRatePct: totalReq > 0 ? Number(((totalErr / totalReq) * 100).toFixed(2)) : 0,
        p50Ms: this.percentile(allDurations, 50),
        p95Ms: this.percentile(allDurations, 95),
        p99Ms: this.percentile(allDurations, 99),
      },
      sagaDurationP95Ms: this.percentile(this.sagaDurationsMs, 95),
      cacheHitRatePct: cacheHitRate,
      counters: { ...this.counters },
      gauges: { ...this.gauges },
      byRoute: byRoute.sort((a, b) => b.requests - a.requests).slice(0, 12),
      timeSeries: Array.from(this.timeSeries.values()).sort((a, b) => a.minuteLabel.localeCompare(b.minuteLabel)),
    };
  }

  toPrometheusText(): string {
    const lines: string[] = [];
    const snap = this.getSnapshot();

    lines.push('# HELP blinkut_http_requests_total Total HTTP requests handled.');
    lines.push('# TYPE blinkut_http_requests_total counter');
    for (const r of snap.byRoute) {
      lines.push(`blinkut_http_requests_total{route="${r.route}"} ${r.requests}`);
    }

    lines.push('# HELP blinkut_http_errors_total Total HTTP errors.');
    lines.push('# TYPE blinkut_http_errors_total counter');
    for (const r of snap.byRoute) {
      lines.push(`blinkut_http_errors_total{route="${r.route}"} ${r.errors}`);
    }

    lines.push('# HELP blinkut_http_duration_ms HTTP latency percentiles.');
    lines.push('# TYPE blinkut_http_duration_ms gauge');
    lines.push(`blinkut_http_duration_ms{quantile="0.50"} ${snap.red.p50Ms}`);
    lines.push(`blinkut_http_duration_ms{quantile="0.95"} ${snap.red.p95Ms}`);
    lines.push(`blinkut_http_duration_ms{quantile="0.99"} ${snap.red.p99Ms}`);

    const counterMap: Record<string, number> = {
      blinkut_inventory_reservations_total: this.counters.reservationsTotal,
      blinkut_inventory_reservations_rejected_stock_total: this.counters.reservationsRejectedStock,
      blinkut_inventory_reservations_rate_limited_total: this.counters.reservationsRateLimited,
      blinkut_inventory_reservations_expired_total: this.counters.reservationsExpired,
      blinkut_inventory_reservations_released_total: this.counters.reservationsReleased,
      blinkut_inventory_reservations_confirmed_total: this.counters.reservationsConfirmed,
      blinkut_checkout_started_total: this.counters.checkoutsStarted,
      blinkut_checkout_confirmed_total: this.counters.checkoutsConfirmed,
      blinkut_checkout_failed_total: this.counters.checkoutsFailed,
      blinkut_payment_failures_total: this.counters.paymentFailures,
      blinkut_payment_webhooks_received_total: this.counters.paymentWebhooksReceived,
      blinkut_payment_webhooks_duplicate_total: this.counters.paymentWebhooksDuplicate,
      blinkut_payment_webhooks_invalid_sig_total: this.counters.paymentWebhooksInvalidSig,
      blinkut_catalog_cache_hits_total: this.counters.catalogCacheHits,
      blinkut_catalog_cache_misses_total: this.counters.catalogCacheMisses,
      blinkut_notifications_sent_total: this.counters.notificationsSent,
      blinkut_notifications_failed_total: this.counters.notificationsFailed,
      blinkut_outbox_published_total: this.counters.outboxPublished,
      blinkut_dlq_enqueued_total: this.counters.dlqEnqueued,
    };

    for (const [metric, value] of Object.entries(counterMap)) {
      lines.push(`# TYPE ${metric} counter`);
      lines.push(`${metric} ${value}`);
    }

    lines.push('# TYPE blinkut_outbox_backlog gauge');
    lines.push(`blinkut_outbox_backlog ${this.gauges.outboxBacklog}`);
    lines.push('# TYPE blinkut_consumer_lag gauge');
    lines.push(`blinkut_consumer_lag ${this.gauges.consumerLag}`);
    lines.push('# TYPE blinkut_dlq_messages gauge');
    lines.push(`blinkut_dlq_messages ${this.gauges.dlqCount}`);
    lines.push('# TYPE blinkut_waiting_room_length gauge');
    lines.push(`blinkut_waiting_room_length ${this.gauges.waitingRoomLength}`);
    lines.push('# TYPE blinkut_catalog_cache_hit_rate_pct gauge');
    lines.push(`blinkut_catalog_cache_hit_rate_pct ${snap.cacheHitRatePct}`);
    lines.push('# TYPE blinkut_checkout_saga_duration_p95_ms gauge');
    lines.push(`blinkut_checkout_saga_duration_p95_ms ${snap.sagaDurationP95Ms}`);

    return `${lines.join('\n')}\n`;
  }
}

export const metrics = new MetricsRegistry();
export { HISTOGRAM_BUCKETS_MS };

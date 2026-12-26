export function formatINR(cents: number): string {
  const rupees = cents / 100;
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: rupees % 1 === 0 ? 0 : 2,
  }).format(rupees);
}

export function formatShortTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString('en-IN', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return iso;
  }
}

export function generateIdempotencyKey(prefix = 'chk'): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function safeDiscountPct(priceCents: number, mrpCents: number): number {
  if (mrpCents <= priceCents || mrpCents <= 0) return 0;
  return Math.round(((mrpCents - priceCents) / mrpCents) * 100);
}

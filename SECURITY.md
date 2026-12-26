# Blinkut Flash Sale — Security & Secret Management

## Authentication & Authorization

- User sessions authenticate via Firebase ID tokens verified server-side with `firebase-admin`.
- Protected mutations (`POST /api/cart/reserve`, `POST /api/checkout`, `/api/reservations/*`, `/api/admin/*`) enforce server-side bearer authentication and ownership/RBAC checks.
- Orders are strictly scoped to their owning `user_id` unless the caller has `admin` or `ops` role.
- `POST /api/eval/setup` is disabled (HTTP `404`) unless `EVAL_MODE=true`.

## Payment Webhook Verification

- Raw request bytes are captured before JSON parsing in `server.ts`.
- Header format: `X-Signature: t=<unix_seconds>,v1=<hex HMAC-SHA256>`.
- Verification uses `crypto.timingSafeEqual` against `HMAC-SHA256(process.env.PAYMENT_WEBHOOK_SECRET, "<t>.<rawBody>")`.
- Replay protection rejects webhooks older than `WEBHOOK_MAX_SKEW_SECONDS` (default 300s).

## Logging & Data Protection

- Structured JSON logs automatically redact sensitive keys (`authorization`, `token`, `password`, `secret`, `x-signature`, `apikey`, `cookie`).
- All SQL queries run through Drizzle ORM parameterized builders or tagged `sql` templates.
- No wildcard CORS headers are emitted on authenticated endpoints.
- Environment secrets are stored exclusively in runtime environment variables (never committed to Git).

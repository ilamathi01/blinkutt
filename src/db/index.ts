import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.ts';

declare global {
  var _postgresPool: Pool | undefined;
}

const TRANSIENT_IDLE_ERROR_CODES = new Set([
  '57P01', // admin_shutdown (e.g. Cloud SQL scale-to-zero / maintenance)
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
]);

function isTransientIdleDisconnect(err: Error & { code?: string }): boolean {
  if (err.code && TRANSIENT_IDLE_ERROR_CODES.has(err.code)) {
    return true;
  }
  const msg = err.message || '';
  return (
    msg.includes('Connection terminated unexpectedly') ||
    msg.includes('terminating connection due to administrator command') ||
    msg.includes('server closed the connection unexpectedly')
  );
}

export const createPool = (): Pool => {
  if (!global._postgresPool) {
    global._postgresPool = new Pool({
      host: process.env['SQL_HOST'],
      user: process.env['SQL_USER'],
      password: process.env['SQL_PASSWORD'],
      database: process.env['SQL_DB_NAME'],
      max: 15,
      connectionTimeoutMillis: 15000,
      idleTimeoutMillis: 15000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10000,
      allowExitOnIdle: true,
    });

    global._postgresPool.on('error', (err: Error & { code?: string }) => {
      const transient = isTransientIdleDisconnect(err);
      const entry = JSON.stringify({
        timestamp: new Date().toISOString(),
        level: transient ? 'WARN' : 'ERROR',
        service: 'database-pool',
        event_type: transient ? 'IdleClientRecycled' : 'PoolError',
        message: transient
          ? 'Idle PostgreSQL client closed by server; pool will open a fresh connection on demand'
          : 'Unexpected error on idle PostgreSQL client',
        error: err.message,
        code: err.code,
      });

      if (transient) {
        console.warn(entry);
      } else {
        console.error(entry);
      }
    });
  }
  return global._postgresPool;
};

export const pool = createPool();
export const db = drizzle(pool, { schema });

import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { eq } from 'drizzle-orm';
import { adminAuth } from '../../src/lib/firebase-admin.ts';
import { db } from '../../src/db/index.ts';
import { users } from '../../src/db/schema.ts';

export type UserRole = 'customer' | 'admin' | 'ops' | 'eval';

export interface AuthenticatedUser {
  id: string;
  uid: string;
  email: string;
  displayName: string;
  role: UserRole;
  isEvalToken?: boolean;
}

export interface AuthRequest extends Request {
  user?: AuthenticatedUser;
  requestId?: string;
  correlationId?: string;
  rawBody?: Buffer;
}

// Runtime secret from environment with ephemeral CSPRNG fallback for sandbox dev
const JWT_SIGNING_SECRET =
  process.env.JWT_SECRET && process.env.JWT_SECRET.trim().length > 0
    ? process.env.JWT_SECRET
    : crypto.randomBytes(32).toString('hex');

const SERVICE_AUTH_SECRET =
  process.env.SERVICE_AUTH_SECRET && process.env.SERVICE_AUTH_SECRET.trim().length > 0
    ? process.env.SERVICE_AUTH_SECRET
    : crypto.randomBytes(32).toString('hex');

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function base64UrlDecode(input: string): string {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(padded, 'base64').toString('utf8');
}

export function signEvalJwt(payload: { sub: string; email?: string; role?: UserRole }, expiresInSec = 7200): string {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const now = Math.floor(Date.now() / 1000);
  const body = base64UrlEncode(
    JSON.stringify({
      sub: payload.sub,
      email: payload.email ?? `${payload.sub}@eval.blinkut.local`,
      role: payload.role ?? 'eval',
      iss: 'blinkut-eval',
      iat: now,
      exp: now + expiresInSec,
    }),
  );
  const sig = crypto
    .createHmac('sha256', JWT_SIGNING_SECRET)
    .update(`${header}.${body}`)
    .digest();
  return `${header}.${body}.${base64UrlEncode(sig)}`;
}

export function verifyEvalJwt(token: string): AuthenticatedUser | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const expected = base64UrlEncode(
    crypto.createHmac('sha256', JWT_SIGNING_SECRET).update(`${header}.${body}`).digest(),
  );
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(base64UrlDecode(body)) as {
      sub?: string;
      email?: string;
      role?: UserRole;
      exp?: number;
      iss?: string;
    };
    if (!parsed.sub || !parsed.exp || parsed.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return {
      id: parsed.sub,
      uid: parsed.sub,
      email: parsed.email ?? `${parsed.sub}@eval.blinkut.local`,
      displayName: parsed.sub,
      role: parsed.role ?? 'eval',
      isEvalToken: parsed.iss === 'blinkut-eval',
    };
  } catch {
    return null;
  }
}

export function signServiceToken(serviceName: string): string {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const now = Math.floor(Date.now() / 1000);
  const body = base64UrlEncode(JSON.stringify({ svc: serviceName, iat: now, exp: now + 300 }));
  const sig = crypto.createHmac('sha256', SERVICE_AUTH_SECRET).update(`${header}.${body}`).digest();
  return `${header}.${body}.${base64UrlEncode(sig)}`;
}

export function verifyServiceToken(token: string): string | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const expected = base64UrlEncode(
    crypto.createHmac('sha256', SERVICE_AUTH_SECRET).update(`${header}.${body}`).digest(),
  );
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  try {
    const parsed = JSON.parse(base64UrlDecode(body)) as { svc?: string; exp?: number };
    if (!parsed.svc || !parsed.exp || parsed.exp < Math.floor(Date.now() / 1000)) return null;
    return parsed.svc;
  } catch {
    return null;
  }
}

export async function upsertUserFromFirebase(uid: string, email: string, displayName?: string): Promise<AuthenticatedUser> {
  const cleanEmail = email || `${uid}@users.blinkut.local`;
  const existing = await db.select().from(users).where(eq(users.uid, uid)).limit(1);
  if (existing[0]) {
    return {
      id: existing[0].id,
      uid: existing[0].uid,
      email: existing[0].email,
      displayName: existing[0].displayName,
      role: existing[0].role as UserRole,
    };
  }

  // First signed-in user or configured admin email gets admin role for operational dashboard access
  const adminEmail = process.env.ADMIN_EMAIL?.toLowerCase();
  const anyUsers = await db.select({ id: users.id }).from(users).limit(1);
  const assignedRole: UserRole =
    (adminEmail && cleanEmail.toLowerCase() === adminEmail) || anyUsers.length === 0 ? 'admin' : 'customer';

  const id = `usr_${uid.slice(0, 20)}`;
  const [created] = await db
    .insert(users)
    .values({
      id,
      uid,
      email: cleanEmail,
      displayName: displayName || cleanEmail.split('@')[0] || 'Customer',
      role: assignedRole,
    })
    .onConflictDoUpdate({
      target: users.uid,
      set: {
        email: cleanEmail,
        updatedAt: new Date(),
      },
    })
    .returning();

  return {
    id: created.id,
    uid: created.uid,
    email: created.email,
    displayName: created.displayName,
    role: created.role as UserRole,
  };
}

export async function resolveBearerUser(authHeader?: string): Promise<AuthenticatedUser | null> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) return null;

  // Check HMAC eval JWT first (fast local verification for load/eval tests)
  const evalUser = verifyEvalJwt(token);
  if (evalUser) return evalUser;

  // Fallback to cryptographic Firebase ID token verification
  try {
    const decoded = await adminAuth.verifyIdToken(token);
    return await upsertUserFromFirebase(decoded.uid, decoded.email ?? '', decoded.name);
  } catch {
    return null;
  }
}

export const requireAuth = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  const user = await resolveBearerUser(req.headers.authorization);
  if (!user) {
    res.status(401).json({ error: 'Unauthorized: valid Bearer token required' });
    return;
  }
  req.user = user;
  next();
};

export const optionalAuth = async (req: AuthRequest, _res: Response, next: NextFunction): Promise<void> => {
  const user = await resolveBearerUser(req.headers.authorization);
  if (user) req.user = user;
  next();
};

export const requireRole = (...roles: UserRole[]) => {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    if (!roles.includes(req.user.role)) {
      res.status(403).json({ error: 'Forbidden: insufficient role permissions' });
      return;
    }
    next();
  };
};

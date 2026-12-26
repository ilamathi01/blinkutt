import { initializeApp, getApps, getApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut } from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';
import type { AuthUser } from '../types.ts';

const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const googleAuthProvider = new GoogleAuthProvider();

export const signInWithGoogle = () => signInWithPopup(auth, googleAuthProvider);
export const logOut = () => signOut(auth);

// Keep short-lived competition demo JWT strictly in memory (never in localStorage).
let demoToken: string | null = null;
let demoSessionPromise: Promise<{ token: string; user: AuthUser } | null> | null = null;

export function clearDemoSession(): void {
  demoToken = null;
  demoSessionPromise = null;
}

export async function initDemoSession(): Promise<{ token: string; user: AuthUser } | null> {
  if (demoToken && demoSessionPromise) {
    return demoSessionPromise;
  }
  demoSessionPromise = (async () => {
    try {
      const res = await fetch('/api/auth/demo-session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      if (!res.ok) return null;
      const json = (await res.json()) as { token?: string; user?: AuthUser };
      if (!json.token || !json.user) return null;
      demoToken = json.token;
      return { token: json.token, user: json.user };
    } catch {
      return null;
    }
  })();
  return demoSessionPromise;
}

export async function authFetch(input: string, init: RequestInit = {}): Promise<Response> {
  await auth.authStateReady();
  const headers = new Headers(init.headers);
  const user = auth.currentUser;
  if (user) {
    const token = await user.getIdToken();
    headers.set('Authorization', `Bearer ${token}`);
  } else {
    if (!demoToken) {
      await initDemoSession();
    }
    if (demoToken) {
      headers.set('Authorization', `Bearer ${demoToken}`);
    }
  }
  if (typeof init.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  return fetch(input, { ...init, headers });
}

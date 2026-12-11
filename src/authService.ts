import { getAuth, onIdTokenChanged, signInWithCustomToken, signInWithEmailAndPassword, signOut } from 'firebase/auth';
import { newFirebaseApp, requireNewDatabase } from './newFirebase';

export const auth = newFirebaseApp ? getAuth(newFirebaseApp) : null;

export function watchAdminSession(callback: (admin: boolean) => void) {
  if (!auth) { callback(false); return () => {}; }
  let generation = 0;
  return onIdTokenChanged(auth, async user => {
    const current = ++generation;
    callback(false);
    if (!user) return;
    try {
      const token = await user.getIdTokenResult();
      if (current === generation) callback(token.claims.admin === true);
    } catch {
      if (current === generation) callback(false);
    }
  });
}

export async function loginAdmin(accessKey: string) {
  requireNewDatabase();
  if (!auth) throw new Error('La cuenta administradora necesita la base nueva.');

  const res = await fetch('/api/admin-session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accessKey: accessKey.trim() })
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(typeof data?.error === 'string' ? data.error : 'No se pudo iniciar la sesión de administración.');
  }

  let user;
  if (typeof data?.token === 'string' && data.token) {
    ({ user } = await signInWithCustomToken(auth, data.token).catch(() => {
      throw new Error('Firebase no pudo validar la sesión de administración. Revisa la configuración del proyecto.');
    }));
  } else if (typeof data?.email === 'string' && data.email && typeof data?.password === 'string' && data.password) {
    ({ user } = await signInWithEmailAndPassword(auth, data.email, data.password).catch(() => {
      throw new Error('Firebase no pudo validar la sesión de administración. Revisa la configuración del proyecto.');
    }));
  } else {
    throw new Error('No se pudo iniciar la sesión de administración.');
  }

  const token = await user.getIdTokenResult(true);
  if (token.claims.admin !== true) {
    await signOut(auth);
    throw new Error('Esta cuenta no tiene permiso de administración.');
  }
}

export async function requireAdmin() {
  const user = auth?.currentUser;
  if (!user || (await user.getIdTokenResult()).claims.admin !== true) {
    throw new Error('Debes iniciar sesión con una cuenta administradora.');
  }
}

export async function adminAuthorizationHeaders(): Promise<Record<string, string>> {
  await requireAdmin();
  return { Authorization: `Bearer ${await auth!.currentUser!.getIdToken()}` };
}

export const logoutAdmin = () => auth ? signOut(auth) : Promise.resolve();

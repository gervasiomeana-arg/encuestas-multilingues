import { getAuth, GoogleAuthProvider, onIdTokenChanged, signInWithCustomToken, signInWithPopup, signOut } from 'firebase/auth';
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

function friendlyGoogleSignInError(err: any): string {
  const code = typeof err?.code === 'string' ? err.code : '';
  if (code === 'auth/popup-blocked') {
    return 'Tu navegador bloqueó la ventana de Google. Pulsa el botón "Ingresar con Google" debajo para completar el acceso.';
  }
  if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
    return 'Se cerró la ventana de Google antes de completar el inicio de sesión.';
  }
  if (code === 'auth/unauthorized-domain') {
    return 'Este dominio no está autorizado en Firebase Authentication (Authorized domains).';
  }
  return err instanceof Error && err.message ? err.message : 'No se pudo iniciar sesión con Google.';
}

export async function loginAdminWithGoogle() {
  requireNewDatabase();
  if (!auth) throw new Error('La cuenta administradora necesita la base nueva.');

  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });

  let user;
  try {
    ({ user } = await signInWithPopup(auth, provider));
  } catch (err: any) {
    throw new Error(friendlyGoogleSignInError(err));
  }

  const token = await user.getIdTokenResult(true);
  if (token.claims.admin !== true) {
    await signOut(auth);
    throw new Error('Esta cuenta de Google no tiene permiso de administración.');
  }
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

  if (data?.method === 'google') {
    await loginAdminWithGoogle();
    return;
  }

  if (typeof data?.token !== 'string' || !data.token) {
    throw new Error('No se pudo iniciar la sesión de administración.');
  }

  const { user } = await signInWithCustomToken(auth, data.token).catch(() => {
    throw new Error('Firebase no pudo validar la sesión de administración. Revisa la configuración del proyecto.');
  });
  const token = await user.getIdTokenResult();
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

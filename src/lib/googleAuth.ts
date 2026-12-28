import { getApp, getApps, initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';

export const GOOGLE_WORKSPACE_SCOPES = [
  'https://www.googleapis.com/auth/spreadsheets',
  'https://www.googleapis.com/auth/drive.metadata.readonly',
] as const;

const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
export const auth = getAuth(app);

/**
 * El token OAuth de Google Workspace se mantiene estrictamente en memoria
 * (nunca en localStorage ni sessionStorage) y se limpia al cerrar sesión o expirar.
 */
let cachedAccessToken: string | null = null;

export function getAccessToken(): string | null {
  return cachedAccessToken;
}

export function invalidateAccessToken(): void {
  cachedAccessToken = null;
}

export function initAuth(onUserChange: (user: User | null) => void): () => void {
  return onAuthStateChanged(auth, (user) => {
    if (!user) {
      cachedAccessToken = null;
    }
    onUserChange(user);
  });
}

export async function googleSignIn(): Promise<{ user: User; accessToken: string }> {
  const provider = new GoogleAuthProvider();
  for (const scope of GOOGLE_WORKSPACE_SCOPES) {
    provider.addScope(scope);
  }
  provider.setCustomParameters({ prompt: 'select_account' });

  try {
    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    const accessToken = credential?.accessToken;
    if (!accessToken) {
      throw new Error(
        'Google no devolvió un token de acceso válido para Google Drive y Google Sheets. Intentá iniciar sesión nuevamente.'
      );
    }
    cachedAccessToken = accessToken;
    return { user: result.user, accessToken };
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code ?? '';
    if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
      throw new Error('Inicio de sesión cancelado. Tocá "Continuar con Google" para conectarte.');
    }
    if (code === 'auth/popup-blocked') {
      throw new Error(
        'El navegador bloqueó la ventana emergente de Google. Habilitá ventanas emergentes para este sitio e intentá de nuevo.'
      );
    }
    if (err instanceof Error) {
      throw err;
    }
    throw new Error('No se pudo iniciar sesión con Google.');
  }
}

export async function logout(): Promise<void> {
  cachedAccessToken = null;
  await signOut(auth);
}

import { getApp, getApps, initializeApp } from 'firebase/app';
import {
  browserLocalPersistence,
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  setPersistence,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';

export const GOOGLE_WORKSPACE_SCOPES = [
  'https://www.googleapis.com/auth/spreadsheets',
] as const;

const TOKEN_STORAGE_KEY = 'picking_de_altura_oauth_token_v1';
/** Los access tokens OAuth de Google duran 60 min; usamos 55 min de margen seguro. */
const TOKEN_TTL_MS = 55 * 60 * 1000;

interface StoredOAuthToken {
  token: string;
  expiresAt: number;
  email?: string;
}

const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
export const auth = getAuth(app);

// Mantener la sesión de Firebase persistente entre recargas y al minimizar en celular
void setPersistence(auth, browserLocalPersistence).catch(() => {
  // Ignorar en entornos sin almacenamiento persistente
});

let cachedTokenRecord: StoredOAuthToken | null = null;

function readStoredToken(): StoredOAuthToken | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(TOKEN_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredOAuthToken>;
    if (
      typeof parsed?.token === 'string' &&
      parsed.token.length > 0 &&
      typeof parsed?.expiresAt === 'number'
    ) {
      if (Date.now() < parsed.expiresAt) {
        return {
          token: parsed.token,
          expiresAt: parsed.expiresAt,
          email: typeof parsed.email === 'string' ? parsed.email : undefined,
        };
      }
      // Expirado: limpiar automáticamente
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors
  }
  return null;
}

function writeStoredToken(record: StoredOAuthToken): void {
  cachedTokenRecord = record;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(TOKEN_STORAGE_KEY, JSON.stringify(record));
    }
  } catch {
    // Ignore quota / private mode errors
  }
}

function clearStoredToken(): void {
  cachedTokenRecord = null;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors
  }
}

export function getAccessToken(expectedEmail?: string | null): string | null {
  if (cachedTokenRecord && Date.now() < cachedTokenRecord.expiresAt) {
    if (
      expectedEmail &&
      cachedTokenRecord.email &&
      cachedTokenRecord.email.toLowerCase() !== expectedEmail.toLowerCase()
    ) {
      clearStoredToken();
      return null;
    }
    return cachedTokenRecord.token;
  }

  const stored = readStoredToken();
  if (!stored) {
    cachedTokenRecord = null;
    return null;
  }
  if (
    expectedEmail &&
    stored.email &&
    stored.email.toLowerCase() !== expectedEmail.toLowerCase()
  ) {
    clearStoredToken();
    return null;
  }
  cachedTokenRecord = stored;
  return stored.token;
}

export function isAccessTokenExpired(expectedEmail?: string | null): boolean {
  return getAccessToken(expectedEmail) === null;
}

export function invalidateAccessToken(): void {
  clearStoredToken();
}

export function initAuth(onUserChange: (user: User | null) => void): () => void {
  return onAuthStateChanged(auth, (user) => {
    if (!user) {
      clearStoredToken();
    }
    onUserChange(user);
  });
}

export async function googleSignIn(
  loginHint?: string
): Promise<{ user: User; accessToken: string }> {
  const provider = new GoogleAuthProvider();
  for (const scope of GOOGLE_WORKSPACE_SCOPES) {
    provider.addScope(scope);
  }
  if (loginHint) {
    provider.setCustomParameters({ login_hint: loginHint });
  } else {
    provider.setCustomParameters({ prompt: 'select_account' });
  }

  try {
    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    const accessToken = credential?.accessToken;
    if (!accessToken) {
      throw new Error(
        'Google no devolvió un token de acceso válido para Google Sheets. Intentá iniciar sesión nuevamente.'
      );
    }
    writeStoredToken({
      token: accessToken,
      expiresAt: Date.now() + TOKEN_TTL_MS,
      email: result.user.email ?? undefined,
    });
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
  clearStoredToken();
  await signOut(auth);
}

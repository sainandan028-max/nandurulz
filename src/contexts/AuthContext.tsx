import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import appConfig from '../config/appConfig';

const DRIVE_READ_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const DRIVE_WRITE_SCOPE = 'https://www.googleapis.com/auth/drive';

const TOKEN_KEY = 'gdrive_access_token';
const EXPIRY_KEY = 'gdrive_token_expiry';
const SCOPE_KEY = 'gdrive_token_scope';
const EMAIL_KEY = 'gdrive_user_email';
const KEEP_SIGNED_IN_KEY = 'gdrive_keep_signed_in';
const UPLOAD_AUTH_KEY = 'gdrive_upload_authorized';

interface AuthContextType {
  accessToken: string | null;
  isAuthenticated: boolean;
  hasUploadAccess: boolean;
  userEmail: string | null;
  login: () => void;
  loginForUpload: () => Promise<string | null>;
  logout: () => void;
}

const AuthContext = createContext<AuthContextType>({
  accessToken: null,
  isAuthenticated: false,
  hasUploadAccess: false,
  userEmail: null,
  login: () => {},
  loginForUpload: async () => null,
  logout: () => {},
});

export const useAuth = () => useContext(AuthContext);

function getStoredAuth(): {
  token: string | null;
  scope: string | null;
  expiry: number;
  email: string | null;
} {
  const token = localStorage.getItem(TOKEN_KEY);
  const expiry = Number(localStorage.getItem(EXPIRY_KEY) || '0');
  const scope = localStorage.getItem(SCOPE_KEY);
  const email = localStorage.getItem(EMAIL_KEY);

  if (!token) {
    return { token: null, scope, expiry: 0, email };
  }
  if (expiry > 0 && Date.now() > expiry) {
    // Keep scope/email/keep_signed_in so we can silently refresh without prompting
    localStorage.removeItem(TOKEN_KEY);
    return { token: null, scope, expiry: 0, email };
  }
  return { token, scope, expiry, email };
}

async function fetchUserEmail(token: string): Promise<string | null> {
  try {
    const res = await fetch(
      'https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)',
      {
        headers: { Authorization: `Bearer ${token}` },
      }
    );
    if (!res.ok) return null;
    const data = await res.json();
    return data?.user?.emailAddress || null;
  } catch {
    return null;
  }
}

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const initial = getStoredAuth();
  const [accessToken, setAccessToken] = useState<string | null>(initial.token);
  const [tokenScope, setTokenScope] = useState<string | null>(initial.scope);
  const [userEmail, setUserEmail] = useState<string | null>(initial.email);
  const [gsiReady, setGsiReady] = useState<boolean>(
    () => Boolean((window as any).google?.accounts?.oauth2)
  );
  const refreshTimerRef = useRef<number | null>(null);
  const inflightSilentRef = useRef<Promise<string | null> | null>(null);

  // Load Google Identity Services script
  useEffect(() => {
    if (!appConfig.googleClientId) return;

    if ((window as any).google?.accounts?.oauth2) {
      setGsiReady(true);
      return;
    }

    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    script.onload = () => setGsiReady(true);
    document.body.appendChild(script);

    return () => {
      if (document.body.contains(script)) {
        document.body.removeChild(script);
      }
    };
  }, []);

  const persistToken = useCallback(
    (token: string, grantedScope: string, expiresInSec?: number) => {
      const expiresInMs = (Number(expiresInSec) || 3600) * 1000;
      const safeExpiry = Date.now() + Math.max(60_000, expiresInMs - 5 * 60_000);

      setAccessToken(token);
      setTokenScope(grantedScope);
      localStorage.setItem(TOKEN_KEY, token);
      localStorage.setItem(EXPIRY_KEY, String(safeExpiry));
      localStorage.setItem(SCOPE_KEY, grantedScope);
      localStorage.setItem(KEEP_SIGNED_IN_KEY, '1');
      if (grantedScope.split(/\s+/).includes(DRIVE_WRITE_SCOPE)) {
        localStorage.setItem(UPLOAD_AUTH_KEY, '1');
      }

      // Cache email hint so future refreshes require zero prompts
      if (!localStorage.getItem(EMAIL_KEY)) {
        void fetchUserEmail(token).then((email) => {
          if (email) {
            setUserEmail(email);
            localStorage.setItem(EMAIL_KEY, email);
          }
        });
      }
    },
    []
  );

  const requestGoogleToken = useCallback(
    (scope: string, silentOnly: boolean): Promise<string | null> => {
      if (silentOnly && inflightSilentRef.current) {
        return inflightSilentRef.current;
      }

      const promise = new Promise<string | null>((resolve) => {
        if (!appConfig.googleClientId) {
          if (!silentOnly) {
            alert('Google Client ID is not configured in appConfig.ts.');
          }
          resolve(null);
          return;
        }

        const oauth2 = (window as any).google?.accounts?.oauth2;
        if (!oauth2) {
          if (!silentOnly) {
            alert('Google Login script is still loading. Please try again in a second.');
          }
          resolve(null);
          return;
        }

        const hint = localStorage.getItem(EMAIL_KEY) || undefined;
        let settled = false;
        const finish = (val: string | null) => {
          if (settled) return;
          settled = true;
          resolve(val);
        };

        const client = oauth2.initTokenClient({
          client_id: appConfig.googleClientId,
          scope,
          hint,
          callback: (response: any) => {
            if (response?.error !== undefined || !response?.access_token) {
              if (!silentOnly) {
                console.error('Google Auth Error:', response);
              }
              finish(null);
              return;
            }
            const grantedScope = response.scope || scope;
            persistToken(response.access_token, grantedScope, response.expires_in);
            finish(response.access_token);
          },
          error_callback: () => {
            finish(null);
          },
        });

        try {
          // Use prompt: 'none' for silent refresh, and prompt: '' (never 'consent') for interactive so repeat sign-ins skip consent
          client.requestAccessToken({ prompt: silentOnly ? 'none' : '' });
        } catch {
          finish(null);
        }
      });

      if (silentOnly) {
        inflightSilentRef.current = promise.finally(() => {
          inflightSilentRef.current = null;
        });
        return inflightSilentRef.current;
      }

      return promise;
    },
    [persistToken]
  );

  // Silently restore or keep session alive in the background while user stays signed in
  useEffect(() => {
    if (!gsiReady) return;
    const keepSignedIn = localStorage.getItem(KEEP_SIGNED_IN_KEY) === '1';
    if (!keepSignedIn) return;

    const preferredScope =
      localStorage.getItem(UPLOAD_AUTH_KEY) === '1'
        ? DRIVE_WRITE_SCOPE
        : localStorage.getItem(SCOPE_KEY) || DRIVE_READ_SCOPE;

    const expiry = Number(localStorage.getItem(EXPIRY_KEY) || '0');
    const msUntilRefresh = expiry > 0 ? Math.max(0, expiry - Date.now() - 2 * 60_000) : 0;

    if (!accessToken || msUntilRefresh === 0) {
      void requestGoogleToken(preferredScope, true);
      return;
    }

    if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    refreshTimerRef.current = window.setTimeout(() => {
      void requestGoogleToken(preferredScope, true);
    }, msUntilRefresh);

    return () => {
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    };
  }, [gsiReady, accessToken, requestGoogleToken]);

  const login = useCallback(() => {
    const scope =
      localStorage.getItem(UPLOAD_AUTH_KEY) === '1' ? DRIVE_WRITE_SCOPE : DRIVE_READ_SCOPE;
    void requestGoogleToken(scope, false);
  }, [requestGoogleToken]);

  const loginForUpload = useCallback(async (): Promise<string | null> => {
    // 1. Reuse existing valid token if it already has upload scope
    const stored = getStoredAuth();
    if (
      stored.token &&
      stored.scope &&
      stored.scope.split(/\s+/).includes(DRIVE_WRITE_SCOPE)
    ) {
      return stored.token;
    }

    // 2. If user already granted upload access earlier on this device, try silent refresh first
    if (localStorage.getItem(UPLOAD_AUTH_KEY) === '1') {
      const silentToken = await requestGoogleToken(DRIVE_WRITE_SCOPE, true);
      if (silentToken) return silentToken;
    }

    // 3. Fallback to normal non-consent prompt (uses cached email hint)
    return await requestGoogleToken(DRIVE_WRITE_SCOPE, false);
  }, [requestGoogleToken]);

  const logout = useCallback(() => {
    const currentToken = accessToken;
    setAccessToken(null);
    setTokenScope(null);
    setUserEmail(null);
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(EXPIRY_KEY);
    localStorage.removeItem(SCOPE_KEY);
    localStorage.removeItem(EMAIL_KEY);
    localStorage.removeItem(KEEP_SIGNED_IN_KEY);
    localStorage.removeItem(UPLOAD_AUTH_KEY);
    if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    if (currentToken && (window as any).google?.accounts?.oauth2?.revoke) {
      try {
        (window as any).google.accounts.oauth2.revoke(currentToken, () => {});
      } catch {
        // Ignore revoke errors
      }
    }
  }, [accessToken]);

  const hasUploadAccess =
    Boolean(accessToken) &&
    Boolean(tokenScope) &&
    tokenScope!.split(/\s+/).includes(DRIVE_WRITE_SCOPE);

  return (
    <AuthContext.Provider
      value={{
        accessToken,
        isAuthenticated: !!accessToken,
        hasUploadAccess,
        userEmail,
        login,
        loginForUpload,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

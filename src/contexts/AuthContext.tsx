import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import appConfig from '../config/appConfig';

const DRIVE_READ_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const DRIVE_WRITE_SCOPE = 'https://www.googleapis.com/auth/drive';

interface AuthContextType {
  accessToken: string | null;
  isAuthenticated: boolean;
  hasUploadAccess: boolean;
  login: () => void;
  loginForUpload: () => Promise<string | null>;
  logout: () => void;
}

const AuthContext = createContext<AuthContextType>({
  accessToken: null,
  isAuthenticated: false,
  hasUploadAccess: false,
  login: () => {},
  loginForUpload: async () => null,
  logout: () => {},
});

export const useAuth = () => useContext(AuthContext);

function getValidStoredToken(): { token: string | null; scope: string | null } {
  const token = localStorage.getItem('gdrive_access_token');
  const expiry = Number(localStorage.getItem('gdrive_token_expiry') || '0');
  const scope = localStorage.getItem('gdrive_token_scope');

  if (!token) return { token: null, scope: null };
  if (expiry > 0 && Date.now() > expiry) {
    localStorage.removeItem('gdrive_access_token');
    localStorage.removeItem('gdrive_token_expiry');
    localStorage.removeItem('gdrive_token_scope');
    return { token: null, scope: null };
  }
  return { token, scope };
}

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const initial = getValidStoredToken();
  const [accessToken, setAccessToken] = useState<string | null>(initial.token);
  const [tokenScope, setTokenScope] = useState<string | null>(initial.scope);

  // Load Google Identity Services script
  useEffect(() => {
    if (!appConfig.googleClientId) return;

    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    document.body.appendChild(script);

    return () => {
      document.body.removeChild(script);
    };
  }, []);

  const requestGoogleToken = useCallback((scope: string): Promise<string | null> => {
    return new Promise((resolve) => {
      if (!appConfig.googleClientId) {
        alert('Google Client ID is not configured in appConfig.ts. You need to create an OAuth Client ID in Google Cloud Console to enable Google Login.');
        resolve(null);
        return;
      }

      if (!(window as any).google?.accounts?.oauth2) {
        alert('Google Login script is still loading or failed to load. Please try again.');
        resolve(null);
        return;
      }

      const client = (window as any).google.accounts.oauth2.initTokenClient({
        client_id: appConfig.googleClientId,
        scope,
        callback: (response: any) => {
          if (response.error !== undefined || !response.access_token) {
            console.error('Google Auth Error:', response);
            alert('Google sign-in failed or was cancelled.');
            resolve(null);
            return;
          }
          const expiresInMs = (Number(response.expires_in) || 3600) * 1000;
          const safeExpiry = Date.now() + Math.max(60_000, expiresInMs - 5 * 60_000);
          const grantedScope = response.scope || scope;

          setAccessToken(response.access_token);
          setTokenScope(grantedScope);
          localStorage.setItem('gdrive_access_token', response.access_token);
          localStorage.setItem('gdrive_token_expiry', String(safeExpiry));
          localStorage.setItem('gdrive_token_scope', grantedScope);
          resolve(response.access_token);
        },
      });

      client.requestAccessToken({ prompt: scope === DRIVE_WRITE_SCOPE ? 'consent' : '' });
    });
  }, []);

  const login = useCallback(() => {
    void requestGoogleToken(DRIVE_READ_SCOPE);
  }, [requestGoogleToken]);

  const loginForUpload = useCallback(async () => {
    return await requestGoogleToken(DRIVE_WRITE_SCOPE);
  }, [requestGoogleToken]);

  const logout = useCallback(() => {
    setAccessToken(null);
    setTokenScope(null);
    localStorage.removeItem('gdrive_access_token');
    localStorage.removeItem('gdrive_token_expiry');
    localStorage.removeItem('gdrive_token_scope');
  }, []);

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
        login,
        loginForUpload,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

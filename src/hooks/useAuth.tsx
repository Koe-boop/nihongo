import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { AuthMode, AuthSession, AuthStorageBackend, AuthUser, UserCloudOverview } from '../types';
import { getApiUrl } from '../utils/apiConfig';
import { useToast } from './useToast';

interface AuthContextValue {
  isLoading: boolean;
  isSubmitting: boolean;
  authReady: boolean;
  storageBackend: AuthStorageBackend | null;
  sessionTtlHours: number;
  user: AuthUser | null;
  session: AuthSession | null;
  isAuthenticated: boolean;
  authError: string | null;
  sessionExpiredNotice: string | null;
  authMode: AuthMode;
  setAuthMode: (mode: AuthMode) => void;
  clearAuthMessages: () => void;
  login: (input: {
    email: string;
    password: string;
    rememberMe?: boolean;
    deviceName?: string;
  }) => Promise<boolean>;
  register: (input: {
    displayName: string;
    email: string;
    password: string;
    rememberMe?: boolean;
    deviceName?: string;
  }) => Promise<boolean>;
  logout: () => Promise<void>;
  refreshSession: () => Promise<void>;
  updateProfile: (displayName: string) => Promise<boolean>;
  changePassword: (input: {
    currentPassword: string;
    newPassword: string;
    revokeOtherSessions?: boolean;
  }) => Promise<boolean>;
  fetchSessions: () => Promise<{ currentSessionId: string; sessions: AuthSession[] } | null>;
  revokeSession: (sessionId: string) => Promise<boolean>;
  fetchCloudOverview: () => Promise<UserCloudOverview | null>;
  authenticatedFetch: (path: string, init?: RequestInit) => Promise<Response>;
  authenticatedFetchForUser: (userId: string, path: string, init?: RequestInit) => Promise<Response>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function detectBrowserDeviceName(): string {
  if (typeof navigator === 'undefined') return 'Web Browser';
  const ua = navigator.userAgent || '';
  const browser = ua.includes('Edg/')
    ? 'Edge'
    : ua.includes('Chrome/')
      ? 'Chrome'
      : ua.includes('Firefox/')
        ? 'Firefox'
        : ua.includes('Safari/')
          ? 'Safari'
          : 'Browser';
  const os = /Android/i.test(ua)
    ? 'Android'
    : /iPhone|iPad|iPod/i.test(ua)
      ? 'iOS'
      : /Mac OS X/i.test(ua)
        ? 'macOS'
        : /Windows/i.test(ua)
          ? 'Windows'
          : /Linux/i.test(ua)
            ? 'Linux'
            : 'Device';
  return `${browser} on ${os}`;
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const { pushToast } = useToast();
  const [isLoading, setIsLoading] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [authReady, setAuthReady] = useState(true);
  const [storageBackend, setStorageBackend] = useState<AuthStorageBackend | null>(null);
  const [sessionTtlHours, setSessionTtlHours] = useState(168);
  const [user, setUser] = useState<AuthUser | null>(null);
  const userRef = useRef<AuthUser | null>(null);
  userRef.current = user;
  const [session, setSession] = useState<AuthSession | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [sessionExpiredNotice, setSessionExpiredNotice] = useState<string | null>(null);
  const [authMode, setAuthMode] = useState<AuthMode>(() => {
    if (typeof window !== 'undefined' && window.location.pathname === '/register') {
      return 'register';
    }
    return 'login';
  });

  // In-memory only fallback token (never stored in localStorage/sessionStorage)
  const memoryAccessTokenRef = useRef<string | null>(null);
  const wasAuthenticatedRef = useRef(false);

  const authFetch = useCallback(async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set('X-Requested-With', 'NihongoStudio');
    if (typeof init.body === 'string' && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    if (memoryAccessTokenRef.current && !headers.has('Authorization')) {
      headers.set('Authorization', `Bearer ${memoryAccessTokenRef.current}`);
    }
    return fetch(getApiUrl(path), {
      ...init,
      headers,
      credentials: 'include',
    });
  }, []);

  const handleSessionExpiryIfNeeded = useCallback(
    (status: number, code?: string, serverError?: string) => {
      if (status !== 401) return false;
      if (code === 'SESSION_EXPIRED' || (wasAuthenticatedRef.current && code === 'SESSION_INVALID')) {
        memoryAccessTokenRef.current = null;
        wasAuthenticatedRef.current = false;
        setUser(null);
        setSession(null);
        setSessionExpiredNotice(
          serverError || 'Your session has expired. Sign in again anytime — your local IndexedDB study data is untouched.'
        );
        return true;
      }
      return false;
    },
    []
  );

  const refreshSession = useCallback(async () => {
    setIsLoading(true);
    try {
      const statusRes = await authFetch('/api/auth/status', { method: 'GET' });
      let hasActiveSession = true;

      if (statusRes.ok) {
        const statusData = (await statusRes.json()) as {
          authReady?: boolean;
          storageBackend?: AuthStorageBackend | null;
          sessionTtlHours?: number;
          hasActiveSession?: boolean;
          sessionExpired?: boolean;
        };
        setAuthReady(Boolean(statusData.authReady));
        setStorageBackend(statusData.storageBackend ?? null);
        if (typeof statusData.sessionTtlHours === 'number') {
          setSessionTtlHours(statusData.sessionTtlHours);
        }
        hasActiveSession = Boolean(statusData.hasActiveSession);

        if (statusData.sessionExpired) {
          memoryAccessTokenRef.current = null;
          wasAuthenticatedRef.current = false;
          setUser(null);
          setSession(null);
          setSessionExpiredNotice(
            'Your session has expired. Sign in again anytime — your local IndexedDB study data is untouched.'
          );
          return;
        }
      }

      if (!hasActiveSession) {
        memoryAccessTokenRef.current = null;
        wasAuthenticatedRef.current = false;
        setUser(null);
        setSession(null);
        return;
      }

      const meRes = await authFetch('/api/auth/me', { method: 'GET' });
      if (meRes.ok) {
        const meData = (await meRes.json()) as {
          user: AuthUser;
          session: AuthSession;
          storageBackend?: AuthStorageBackend;
        };
        setUser(meData.user);
        setSession(meData.session);
        if (meData.storageBackend) {
          setStorageBackend(meData.storageBackend);
        }
        wasAuthenticatedRef.current = true;
        setSessionExpiredNotice(null);
      } else {
        const errPayload = (await meRes.json().catch(() => ({}))) as {
          error?: string;
          code?: string;
        };
        const handledExpiry = handleSessionExpiryIfNeeded(
          meRes.status,
          errPayload.code,
          errPayload.error
        );
        if (!handledExpiry) {
          memoryAccessTokenRef.current = null;
          wasAuthenticatedRef.current = false;
          setUser(null);
          setSession(null);
        }
      }
    } catch {
      // Keep app usable offline without surfacing destructive network modals
    } finally {
      setIsLoading(false);
    }
  }, [authFetch, handleSessionExpiryIfNeeded]);

  useEffect(() => {
    void refreshSession();
  }, [refreshSession]);

  // Periodically check session validity while signed in so expiry is caught promptly
  useEffect(() => {
    if (!session) return;
    const expiresMs = new Date(session.expiresAt).getTime();
    if (!Number.isFinite(expiresMs)) return;

    const msUntilExpiry = expiresMs - Date.now();
    if (msUntilExpiry <= 0) {
      void refreshSession();
      return;
    }

    const delayMs = Math.min(msUntilExpiry + 500, 60 * 60 * 1000);
    const timer = window.setTimeout(() => {
      void refreshSession();
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [session, refreshSession]);

  const clearAuthMessages = useCallback(() => {
    setAuthError(null);
    setSessionExpiredNotice(null);
  }, []);

  const login = useCallback(
    async (input: {
      email: string;
      password: string;
      rememberMe?: boolean;
      deviceName?: string;
    }) => {
      setIsSubmitting(true);
      setAuthError(null);
      try {
        const res = await authFetch('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({
            email: input.email.trim(),
            password: input.password,
            rememberMe: input.rememberMe !== false,
            deviceName: input.deviceName || detectBrowserDeviceName(),
          }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          error?: string;
          message?: string;
          user?: AuthUser;
          session?: AuthSession;
          accessToken?: string;
          storageBackend?: AuthStorageBackend;
        };

        if (!res.ok || !data.user || !data.session) {
          setAuthError(data.error || 'Unable to sign in. Please check your credentials.');
          return false;
        }

        memoryAccessTokenRef.current = data.accessToken ?? null;
        wasAuthenticatedRef.current = true;
        setUser(data.user);
        setSession(data.session);
        if (data.storageBackend) {
          setStorageBackend(data.storageBackend);
        }
        setSessionExpiredNotice(null);
        pushToast({
          type: 'success',
          title: `Signed in as ${data.user.displayName}`,
          description: 'Session active. Local IndexedDB data remains untouched.',
        });
        return true;
      } catch {
        setAuthError('Network error while connecting to the authentication server.');
        return false;
      } finally {
        setIsSubmitting(false);
      }
    },
    [authFetch, pushToast]
  );

  const register = useCallback(
    async (input: {
      displayName: string;
      email: string;
      password: string;
      rememberMe?: boolean;
      deviceName?: string;
    }) => {
      setIsSubmitting(true);
      setAuthError(null);
      try {
        const res = await authFetch('/api/auth/register', {
          method: 'POST',
          body: JSON.stringify({
            displayName: input.displayName.trim(),
            email: input.email.trim(),
            password: input.password,
            rememberMe: input.rememberMe !== false,
            deviceName: input.deviceName || detectBrowserDeviceName(),
          }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          error?: string;
          message?: string;
          user?: AuthUser;
          session?: AuthSession;
          accessToken?: string;
          storageBackend?: AuthStorageBackend;
        };

        if (res.status === 202) {
          setAuthMode('login');
          pushToast({
            type: 'info',
            title: 'Registration request received',
            description: data.message || 'If this address can be registered, the request has been processed. Try signing in.',
          });
          return true;
        }

        if (!res.ok || !data.user || !data.session) {
          setAuthError(data.error || 'Unable to create your account.');
          return false;
        }

        memoryAccessTokenRef.current = data.accessToken ?? null;
        wasAuthenticatedRef.current = true;
        setUser(data.user);
        setSession(data.session);
        setAuthMode('login');
        if (data.storageBackend) {
          setStorageBackend(data.storageBackend);
        }
        setSessionExpiredNotice(null);
        pushToast({
          type: 'success',
          title: 'Account created & signed in',
          description: `Welcome, ${data.user.displayName}. Your local study data remains safe on this device.`,
        });
        return true;
      } catch {
        setAuthError('Network error while creating your account.');
        return false;
      } finally {
        setIsSubmitting(false);
      }
    },
    [authFetch, pushToast]
  );

  const logout = useCallback(async () => {
    setIsSubmitting(true);
    setAuthError(null);
    try {
      await authFetch('/api/auth/logout', { method: 'POST' });
    } catch {
      // Clear local session state even if network failed
    } finally {
      memoryAccessTokenRef.current = null;
      wasAuthenticatedRef.current = false;
      setUser(null);
      setSession(null);
      setAuthMode('login');
      setSessionExpiredNotice(null);
      setIsSubmitting(false);
      if (typeof window !== 'undefined' && window.location.pathname === '/register') {
        window.history.replaceState(null, '', '/login');
      }
      pushToast({
        type: 'info',
        title: 'Signed out',
        description: 'Your local IndexedDB learning workspace remains available.',
      });
    }
  }, [authFetch, pushToast]);

  const updateProfile = useCallback(
    async (displayName: string) => {
      setIsSubmitting(true);
      setAuthError(null);
      try {
        const res = await authFetch('/api/auth/profile', {
          method: 'PATCH',
          body: JSON.stringify({ displayName: displayName.trim() }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          error?: string;
          code?: string;
          user?: AuthUser;
        };
        if (handleSessionExpiryIfNeeded(res.status, data.code, data.error)) {
          return false;
        }
        if (!res.ok || !data.user) {
          setAuthError(data.error || 'Unable to update display name.');
          return false;
        }
        setUser(data.user);
        pushToast({
          type: 'success',
          title: 'Account profile updated',
        });
        return true;
      } catch {
        setAuthError('Network error while updating profile.');
        return false;
      } finally {
        setIsSubmitting(false);
      }
    },
    [authFetch, handleSessionExpiryIfNeeded, pushToast]
  );

  const changePassword = useCallback(
    async (input: {
      currentPassword: string;
      newPassword: string;
      revokeOtherSessions?: boolean;
    }) => {
      setIsSubmitting(true);
      setAuthError(null);
      try {
        const res = await authFetch('/api/auth/password', {
          method: 'POST',
          body: JSON.stringify(input),
        });
        const data = (await res.json().catch(() => ({}))) as {
          error?: string;
          code?: string;
          otherSessionsRevoked?: boolean;
        };
        if (handleSessionExpiryIfNeeded(res.status, data.code, data.error)) {
          return false;
        }
        if (!res.ok) {
          setAuthError(data.error || 'Unable to change password.');
          return false;
        }
        pushToast({
          type: 'success',
          title: 'Password updated',
          description: data.otherSessionsRevoked
            ? 'Other active device sessions were signed out.'
            : undefined,
        });
        return true;
      } catch {
        setAuthError('Network error while changing password.');
        return false;
      } finally {
        setIsSubmitting(false);
      }
    },
    [authFetch, handleSessionExpiryIfNeeded, pushToast]
  );

  const fetchSessions = useCallback(async () => {
    const res = await authFetch('/api/auth/sessions', { method: 'GET' });
    const data = (await res.json().catch(() => ({}))) as {
      error?: string;
      code?: string;
      currentSessionId?: string;
      sessions?: AuthSession[];
    };
    if (handleSessionExpiryIfNeeded(res.status, data.code, data.error)) {
      return null;
    }
    if (!res.ok || !data.sessions) {
      return null;
    }
    return {
      currentSessionId: data.currentSessionId || '',
      sessions: data.sessions,
    };
  }, [authFetch, handleSessionExpiryIfNeeded]);

  const revokeSession = useCallback(
    async (sessionId: string) => {
      const res = await authFetch(`/api/auth/sessions/${encodeURIComponent(sessionId)}`, {
        method: 'DELETE',
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        code?: string;
        revokedCurrentSession?: boolean;
      };
      if (handleSessionExpiryIfNeeded(res.status, data.code, data.error)) {
        return false;
      }
      if (!res.ok) {
        setAuthError(data.error || 'Unable to revoke session.');
        return false;
      }
      if (data.revokedCurrentSession) {
        memoryAccessTokenRef.current = null;
        wasAuthenticatedRef.current = false;
        setUser(null);
        setSession(null);
      }
      pushToast({
        type: 'info',
        title: data.revokedCurrentSession ? 'Signed out of current device' : 'Device session revoked',
      });
      return true;
    },
    [authFetch, handleSessionExpiryIfNeeded, pushToast]
  );

  const fetchCloudOverview = useCallback(async () => {
    const res = await authFetch('/api/cloud/overview', { method: 'GET' });
    const data = (await res.json().catch(() => ({}))) as UserCloudOverview & {
      error?: string;
      code?: string;
    };
    if (handleSessionExpiryIfNeeded(res.status, data.code, data.error)) {
      return null;
    }
    if (!res.ok) {
      return null;
    }
    return data;
  }, [authFetch, handleSessionExpiryIfNeeded]);

  const authenticatedFetch = useCallback(
    async (path: string, init: RequestInit = {}): Promise<Response> => {
      const res = await authFetch(path, init);
      if (res.status === 401) {
        try {
          const clone = res.clone();
          const errPayload = (await clone.json()) as { error?: string; code?: string };
          handleSessionExpiryIfNeeded(res.status, errPayload.code, errPayload.error);
        } catch {
          // Ignore non-JSON 401 bodies
        }
      }
      return res;
    },
    [authFetch, handleSessionExpiryIfNeeded]
  );

  const authenticatedFetchForUser = useCallback(
    async (expectedUserId: string, path: string, init: RequestInit = {}): Promise<Response> => {
      if (!expectedUserId || userRef.current?.id !== expectedUserId || !wasAuthenticatedRef.current) {
        throw new Error('Authentication changed; this account operation was cancelled.');
      }
      // authFetch snapshots the in-memory bearer token synchronously before it
      // starts fetch, so a later account switch cannot retarget this request.
      const res = await authFetch(path, init);
      if (userRef.current?.id !== expectedUserId) {
        throw new Error('Authentication changed; this account operation was cancelled.');
      }
      if (res.status === 401) {
        try {
          const clone = res.clone();
          const errPayload = (await clone.json()) as { error?: string; code?: string };
          handleSessionExpiryIfNeeded(res.status, errPayload.code, errPayload.error);
        } catch {
          // Ignore non-JSON 401 bodies.
        }
      }
      return res;
    },
    [authFetch, handleSessionExpiryIfNeeded],
  );

  return (
    <AuthContext.Provider
      value={{
        isLoading,
        isSubmitting,
        authReady,
        storageBackend,
        sessionTtlHours,
        user,
        session,
        isAuthenticated: Boolean(user && session),
        authError,
        sessionExpiredNotice,
        authMode,
        setAuthMode,
        clearAuthMessages,
        login,
        register,
        logout,
        refreshSession,
        updateProfile,
        changePassword,
        fetchSessions,
        revokeSession,
        fetchCloudOverview,
        authenticatedFetch,
        authenticatedFetchForUser,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside AuthProvider');
  }
  return ctx;
}

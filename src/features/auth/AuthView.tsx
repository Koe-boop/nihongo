import {
  AlertCircle,
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Laptop,
  Loader2,
  LogIn,
  LogOut,
  MonitorSmartphone,
  ShieldCheck,
  Smartphone,
  Trash2,
  UserCheck,
  UserPlus,
} from 'lucide-react';
import React, { useCallback, useEffect, useState } from 'react';
import { CloudSyncPanel } from '../../components/sync/CloudSyncPanel';
import { detectBrowserDeviceName, useAuth } from '../../hooks/useAuth';
import { useNihongoStore } from '../../hooks/useNihongoStore';
import { AuthSession, UserCloudOverview } from '../../types';

function formatDateTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

export function AuthView() {
  const { setActiveTab } = useNihongoStore();
  const {
    isLoading,
    isSubmitting,
    authReady,
    storageBackend,
    sessionTtlHours,
    user,
    session,
    isAuthenticated,
    authError,
    sessionExpiredNotice,
    authMode,
    setAuthMode,
    clearAuthMessages,
    login,
    register,
    logout,
    updateProfile,
    changePassword,
    fetchSessions,
    revokeSession,
    fetchCloudOverview,
  } = useAuth();

  // Login / Register form state
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [deviceName, setDeviceName] = useState(() => detectBrowserDeviceName());
  const [rememberMe, setRememberMe] = useState(true);
  const [showPassword, setShowPassword] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  // Authenticated account management state
  const [profileNameDraft, setProfileNameDraft] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [revokeOtherSessions, setRevokeOtherSessions] = useState(true);
  const [passwordNotice, setPasswordNotice] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);
  const [sessions, setSessions] = useState<AuthSession[]>([]);
  const [currentSessionId, setCurrentSessionId] = useState('');
  const [loadingSessions, setLoadingSessions] = useState(false);
  const [overview, setOverview] = useState<UserCloudOverview | null>(null);

  const loadAccountDetails = useCallback(async () => {
    setLoadingSessions(true);
    try {
      const [sessRes, overviewRes] = await Promise.all([fetchSessions(), fetchCloudOverview()]);
      if (sessRes) {
        setSessions(sessRes.sessions);
        setCurrentSessionId(sessRes.currentSessionId);
      }
      if (overviewRes) {
        setOverview(overviewRes);
      }
    } finally {
      setLoadingSessions(false);
    }
  }, [fetchSessions, fetchCloudOverview]);

  useEffect(() => {
    if (user) {
      setProfileNameDraft(user.displayName);
      void loadAccountDetails();
    } else {
      setSessions([]);
      setOverview(null);
    }
  }, [user, loadAccountDetails]);

  const handleModeSwitch = (mode: 'login' | 'register') => {
    setAuthMode(mode);
    setLocalError(null);
    clearAuthMessages();
    if (typeof window !== 'undefined') {
      const targetPath = mode === 'register' ? '/register' : '/login';
      if (window.location.pathname !== targetPath) {
        window.history.replaceState(null, '', targetPath);
      }
    }
  };

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    clearAuthMessages();

    if (!email.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.trim())) {
      setLocalError('Please enter a valid email address.');
      return;
    }
    if (!password) {
      setLocalError('Please enter your password.');
      return;
    }

    const ok = await login({
      email,
      password,
      rememberMe,
      deviceName,
    });
    if (ok) {
      setPassword('');
    }
  };

  const handleRegisterSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    clearAuthMessages();

    if (displayName.trim().length < 1 || displayName.trim().length > 60) {
      setLocalError('Display name must be between 1 and 60 characters.');
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.trim())) {
      setLocalError('Please enter a valid email address.');
      return;
    }
    if (password.length < 8) {
      setLocalError('Password must be at least 8 characters long.');
      return;
    }
    if (!/[a-zA-Z]/.test(password) || !/[0-9!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?`~]/.test(password)) {
      setLocalError('Password must include at least one letter and one number or symbol.');
      return;
    }
    if (password !== confirmPassword) {
      setLocalError('Passwords do not match.');
      return;
    }

    const ok = await register({
      displayName,
      email,
      password,
      rememberMe,
      deviceName,
    });
    if (ok) {
      setPassword('');
      setConfirmPassword('');
    }
  };

  const handleProfileUpdate = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    if (!profileNameDraft.trim()) {
      setLocalError('Display name cannot be empty.');
      return;
    }
    await updateProfile(profileNameDraft);
  };

  const handlePasswordChange = async (e: React.FormEvent) => {
    e.preventDefault();
    setPasswordNotice(null);
    if (!currentPassword) {
      setPasswordNotice({ type: 'error', text: 'Enter your current password.' });
      return;
    }
    if (newPassword.length < 8) {
      setPasswordNotice({ type: 'error', text: 'New password must be at least 8 characters.' });
      return;
    }
    if (newPassword !== confirmNewPassword) {
      setPasswordNotice({ type: 'error', text: 'New passwords do not match.' });
      return;
    }

    const ok = await changePassword({
      currentPassword,
      newPassword,
      revokeOtherSessions,
    });
    if (ok) {
      setCurrentPassword('');
      setNewPassword('');
      setConfirmNewPassword('');
      setPasswordNotice({
        type: 'success',
        text: revokeOtherSessions
          ? 'Password changed and other device sessions signed out.'
          : 'Password changed successfully.',
      });
      await loadAccountDetails();
    } else {
      setPasswordNotice({
        type: 'error',
        text: authError || 'Unable to update password.',
      });
    }
  };

  const handleRevokeSession = async (sessionId: string) => {
    const ok = await revokeSession(sessionId);
    if (ok) {
      await loadAccountDetails();
    }
  };

  if (isLoading) {
    return (
      <div className="max-w-4xl py-16 flex flex-col items-center justify-center gap-3 text-center">
        <Loader2 className="w-7 h-7 animate-spin text-[#2563EB] dark:text-[#38BDF8]" />
        <p className="text-sm font-medium text-[#64748B] dark:text-slate-400">
          Checking authentication session...
        </p>
      </div>
    );
  }

  if (isAuthenticated && user && session) {
    return (
      <div className="space-y-8 max-w-4xl">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-[#172033] dark:text-slate-100">
              Account &amp; Security
            </h1>
            <p className="mt-1 text-sm text-[#64748B] dark:text-slate-400">
              Manage your Nihongo Studio identity, password, and signed-in Laptop &amp; Android sessions.
            </p>
          </div>
          <button
            type="button"
            disabled={isSubmitting}
            onClick={() => void logout()}
            className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-semibold text-[#172033] dark:text-slate-100 whitespace-nowrap shrink-0 disabled:opacity-60"
          >
            <LogOut className="w-4 h-4" />
            <span>Sign Out</span>
          </button>
        </div>

        {/* Account Status & Private Cloud Overview */}
        <section className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-5 sm:p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3.5 min-w-0">
              <div className="w-12 h-12 rounded-2xl bg-[#2563EB]/10 dark:bg-[#38BDF8]/15 text-[#2563EB] dark:text-[#38BDF8] flex items-center justify-center shrink-0">
                <UserCheck className="w-6 h-6" />
              </div>
              <div className="min-w-0">
                <h2 className="text-base font-semibold text-[#172033] dark:text-slate-100 truncate">
                  {user.displayName}
                </h2>
                <p className="text-xs text-[#64748B] dark:text-slate-400 truncate">
                  {user.email}
                </p>
                <p className="text-[11px] text-[#64748B]/80 dark:text-slate-400/80">
                  {storageBackend === 'postgresql' ? 'PostgreSQL Account' : 'Preview Session Store'}
                </p>
              </div>
            </div>

            <div className="text-left sm:text-right text-xs text-[#64748B] dark:text-slate-400 space-y-0.5 tabular-nums">
              <p>Current device: {session.deviceName}</p>
              <p>Session expires: {formatDateTime(session.expiresAt)}</p>
            </div>
          </div>

          {overview && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2 border-t border-slate-100 dark:border-slate-800/80">
              <div className="rounded-xl bg-[#F5F8FF] dark:bg-slate-900/70 p-3.5">
                <p className="text-xs text-[#64748B] dark:text-slate-400">Cloud Materials</p>
                <p className="mt-1 text-lg font-bold tabular-nums text-[#172033] dark:text-slate-100">
                  {overview.counts.learningMaterials}
                </p>
              </div>
              <div className="rounded-xl bg-[#F5F8FF] dark:bg-slate-900/70 p-3.5">
                <p className="text-xs text-[#64748B] dark:text-slate-400">Cloud Vocabulary</p>
                <p className="mt-1 text-lg font-bold tabular-nums text-[#172033] dark:text-slate-100">
                  {overview.counts.vocabulary}
                </p>
              </div>
              <div className="rounded-xl bg-[#F5F8FF] dark:bg-slate-900/70 p-3.5">
                <p className="text-xs text-[#64748B] dark:text-slate-400">Cloud Audio Refs</p>
                <p className="mt-1 text-lg font-bold tabular-nums text-[#172033] dark:text-slate-100">
                  {overview.counts.audioFiles}
                </p>
              </div>
              <div className="rounded-xl bg-[#F5F8FF] dark:bg-slate-900/70 p-3.5">
                <p className="text-xs text-[#64748B] dark:text-slate-400">Active Sessions</p>
                <p className="mt-1 text-lg font-bold tabular-nums text-[#172033] dark:text-slate-100">
                  {overview.counts.activeSessions}
                </p>
              </div>
            </div>
          )}

          <p className="text-xs text-[#64748B] dark:text-slate-400">
            Bidirectional Cloud Sync keeps your 12 IndexedDB stores synchronized across your signed-in Laptop and Android browsers while preserving your local Backup &amp; Restore archives.
          </p>
        </section>

        {/* Cloud Sync Controls & Conflict Resolution */}
        <CloudSyncPanel compact />

        {/* Update Display Name */}
        <section className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-5 sm:p-6 space-y-4">
          <h2 className="text-base font-semibold text-[#172033] dark:text-slate-100">
            Account Profile
          </h2>
          <form onSubmit={(e) => void handleProfileUpdate(e)} className="flex flex-col sm:flex-row gap-3 items-stretch sm:items-end">
            <label className="flex-1 block space-y-1.5">
              <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
                Account Display Name
              </span>
              <input
                type="text"
                value={profileNameDraft}
                onChange={(e) => setProfileNameDraft(e.target.value)}
                maxLength={60}
                required
                className="w-full h-11 px-3.5 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm text-[#172033] dark:text-slate-100"
              />
            </label>
            <button
              type="submit"
              disabled={isSubmitting}
              className="min-h-[44px] px-5 py-2.5 rounded-xl bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-xs font-semibold whitespace-nowrap shrink-0 disabled:opacity-60"
            >
              Save Profile
            </button>
          </form>
          {(localError || authError) && (
            <p role="alert" className="text-xs text-red-600 dark:text-red-400 flex items-center gap-1.5">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{localError || authError}</span>
            </p>
          )}
        </section>

        {/* Change Password */}
        <section className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-5 sm:p-6 space-y-4">
          <div className="flex items-center gap-2">
            <KeyRound className="w-4 h-4 text-[#2563EB] dark:text-[#38BDF8]" />
            <h2 className="text-base font-semibold text-[#172033] dark:text-slate-100">
              Change Password
            </h2>
          </div>

          <form onSubmit={(e) => void handlePasswordChange(e)} className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
                  Current Password
                </span>
                <input
                  type="password"
                  autoComplete="current-password"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  required
                  className="w-full h-11 px-3.5 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm"
                />
              </label>

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
                  New Password
                </span>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  required
                  className="w-full h-11 px-3.5 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm"
                />
              </label>

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
                  Confirm New Password
                </span>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={confirmNewPassword}
                  onChange={(e) => setConfirmNewPassword(e.target.value)}
                  required
                  className="w-full h-11 px-3.5 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm"
                />
              </label>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <label className="inline-flex items-center gap-2 text-xs text-[#64748B] dark:text-slate-400 cursor-pointer">
                <input
                  type="checkbox"
                  checked={revokeOtherSessions}
                  onChange={(e) => setRevokeOtherSessions(e.target.checked)}
                  className="w-4 h-4 rounded border-slate-300 text-[#2563EB]"
                />
                <span>Sign out all other devices after updating password</span>
              </label>

              <button
                type="submit"
                disabled={isSubmitting}
                className="min-h-[44px] px-5 py-2.5 rounded-xl bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-xs font-semibold whitespace-nowrap shrink-0 disabled:opacity-60"
              >
                Update Password
              </button>
            </div>

            {passwordNotice && (
              <p
                role={passwordNotice.type === 'error' ? 'alert' : 'status'}
                className={`text-xs flex items-center gap-1.5 ${
                  passwordNotice.type === 'error'
                    ? 'text-red-600 dark:text-red-400'
                    : 'text-[#16A34A] dark:text-emerald-400'
                }`}
              >
                {passwordNotice.type === 'error' ? (
                  <AlertCircle className="w-4 h-4 shrink-0" />
                ) : (
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                )}
                <span>{passwordNotice.text}</span>
              </p>
            )}
          </form>
        </section>

        {/* Active Devices & Sessions */}
        <section className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-5 sm:p-6 space-y-4">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <MonitorSmartphone className="w-4 h-4 text-[#2563EB] dark:text-[#38BDF8]" />
              <h2 className="text-base font-semibold text-[#172033] dark:text-slate-100">
                Active Device Sessions
              </h2>
            </div>
            <button
              type="button"
              onClick={() => void loadAccountDetails()}
              disabled={loadingSessions}
              className="min-h-[44px] px-3.5 py-2 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 text-xs font-medium text-[#64748B] dark:text-slate-300 hover:text-[#172033] dark:hover:text-white whitespace-nowrap"
            >
              {loadingSessions ? 'Refreshing...' : 'Refresh'}
            </button>
          </div>

          <div className="divide-y divide-slate-100 dark:divide-slate-800/80">
            {sessions.map((item) => {
              const isCurrent = item.id === currentSessionId;
              const isMobile = item.platform === 'web-android' || item.platform === 'web-ios';
              return (
                <div
                  key={item.id}
                  className="py-3.5 flex flex-wrap items-center justify-between gap-3"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-9 h-9 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 flex items-center justify-center text-[#64748B] dark:text-slate-300 shrink-0">
                      {isMobile ? (
                        <Smartphone className="w-4 h-4" />
                      ) : (
                        <Laptop className="w-4 h-4" />
                      )}
                    </div>
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-[#172033] dark:text-slate-100 truncate">
                        {item.deviceName}
                        {isCurrent ? ' (This device)' : ''}
                      </p>
                      <p className="text-xs text-[#64748B] dark:text-slate-400 tabular-nums">
                        Last active: {formatDateTime(item.lastActiveAt)} · Expires: {formatDateTime(item.expiresAt)}
                      </p>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => void handleRevokeSession(item.id)}
                    className="min-h-[40px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-red-50 dark:hover:bg-red-950/40 text-xs font-semibold text-[#64748B] hover:text-red-600 dark:text-slate-300 dark:hover:text-red-400 whitespace-nowrap shrink-0"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>{isCurrent ? 'Sign Out' : 'Revoke'}</span>
                  </button>
                </div>
              );
            })}
            {sessions.length === 0 && !loadingSessions && (
              <p className="py-4 text-xs text-[#64748B] dark:text-slate-400">
                No active sessions recorded.
              </p>
            )}
          </div>
        </section>
      </div>
    );
  }

  const displayedError = localError || authError;

  return (
    <div className="max-w-5xl mx-auto py-2 sm:py-4">
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
        {/* Left Informational Context */}
        <div className="lg:col-span-5 space-y-5">
          <div>
            <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-[#172033] dark:text-slate-100 text-balance">
              Nihongo Studio Cloud Account
            </h1>
            <p className="mt-2 text-sm text-[#64748B] dark:text-slate-400 leading-relaxed">
              Sign in or create your personal account to prepare your Laptop and Android browsers for secure cross-device Cloud Sync.
            </p>
          </div>

          <div className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-5 space-y-3">
            <div className="flex items-center gap-2 text-sm font-semibold text-[#172033] dark:text-slate-100">
              <ShieldCheck className="w-4 h-4 text-[#16A34A]" />
              <span>Local Data Stays Safe</span>
            </div>
            <p className="text-xs text-[#64748B] dark:text-slate-400 leading-relaxed">
              Signing in or out never deletes or overwrites your existing IndexedDB v3 materials, audio files, vocabulary, or Backup &amp; Restore archives.
            </p>
            <p className="text-xs text-[#64748B] dark:text-slate-400 leading-relaxed">
              You can continue using every study studio offline or switch back to the workspace anytime.
            </p>
          </div>

          <button
            type="button"
            onClick={() => setActiveTab('home')}
            className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800 text-xs font-semibold text-[#172033] dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap"
          >
            <span>Return to Study Workspace</span>
          </button>
        </div>

        {/* Right Login / Registration Card */}
        <div className="lg:col-span-7 rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-5 sm:p-7 space-y-6">
          {/* Segmented Mode Toggle */}
          <div className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-[#F5F8FF] dark:bg-slate-900 border border-slate-200/70 dark:border-slate-800">
            <button
              type="button"
              onClick={() => handleModeSwitch('login')}
              className={`min-h-[44px] inline-flex items-center justify-center gap-2 rounded-lg text-sm font-semibold transition-colors whitespace-nowrap ${
                authMode === 'login'
                  ? 'bg-white dark:bg-[#0F172A] text-[#172033] dark:text-slate-100 shadow-sm'
                  : 'text-[#64748B] dark:text-slate-400 hover:text-[#172033] dark:hover:text-slate-200'
              }`}
            >
              <LogIn className="w-4 h-4 shrink-0" />
              <span>Sign In</span>
            </button>
            <button
              type="button"
              onClick={() => handleModeSwitch('register')}
              className={`min-h-[44px] inline-flex items-center justify-center gap-2 rounded-lg text-sm font-semibold transition-colors whitespace-nowrap ${
                authMode === 'register'
                  ? 'bg-white dark:bg-[#0F172A] text-[#172033] dark:text-slate-100 shadow-sm'
                  : 'text-[#64748B] dark:text-slate-400 hover:text-[#172033] dark:hover:text-slate-200'
              }`}
            >
              <UserPlus className="w-4 h-4 shrink-0" />
              <span>Create Account</span>
            </button>
          </div>

          {!authReady && (
            <div
              role="alert"
              className="rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/70 p-3.5 text-xs text-amber-800 dark:text-amber-300"
            >
              Server authentication requires PostgreSQL (DATABASE_URL) in production mode. Local IndexedDB study tools remain fully usable.
            </div>
          )}

          {sessionExpiredNotice && (
            <div
              role="status"
              className="rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/70 p-3.5 flex items-start gap-2.5 text-xs text-amber-800 dark:text-amber-300"
            >
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{sessionExpiredNotice}</span>
            </div>
          )}

          {displayedError && (
            <div
              role="alert"
              className="rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/70 p-3.5 flex items-start gap-2.5 text-xs text-red-700 dark:text-red-300"
            >
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{displayedError}</span>
            </div>
          )}

          {authMode === 'login' ? (
            <form onSubmit={(e) => void handleLoginSubmit(e)} className="space-y-4">
              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
                  Email Address
                </span>
                <input
                  type="email"
                  autoComplete="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="learner@example.com"
                  required
                  className="w-full h-11 px-3.5 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm text-[#172033] dark:text-slate-100"
                />
              </label>

              <div className="space-y-1.5">
                <label className="block space-y-1.5">
                  <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
                    Password
                  </span>
                  <div className="relative">
                    <input
                      type={showPassword ? 'text' : 'password'}
                      autoComplete="current-password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Enter your password"
                      required
                      className="w-full h-11 pl-3.5 pr-11 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm text-[#172033] dark:text-slate-100"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((prev) => !prev)}
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                      className="absolute right-1 top-1/2 -translate-y-1/2 min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg text-[#64748B] hover:text-[#172033] dark:text-slate-400 dark:hover:text-slate-200"
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </label>
              </div>

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
                  Device Label
                </span>
                <input
                  type="text"
                  value={deviceName}
                  onChange={(e) => setDeviceName(e.target.value)}
                  maxLength={80}
                  className="w-full h-11 px-3.5 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm text-[#172033] dark:text-slate-100"
                />
              </label>

              <label className="flex items-center gap-2.5 text-xs text-[#64748B] dark:text-slate-400 cursor-pointer py-1">
                <input
                  type="checkbox"
                  checked={rememberMe}
                  onChange={(e) => setRememberMe(e.target.checked)}
                  className="w-4 h-4 rounded border-slate-300 text-[#2563EB]"
                />
                <span>Keep me signed in on this device ({Math.round(sessionTtlHours / 24)} days)</span>
              </label>

              <button
                type="submit"
                disabled={isSubmitting || !authReady}
                className="w-full min-h-[46px] inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-sm font-semibold shadow-sm shadow-blue-600/20 disabled:opacity-60 transition-colors whitespace-nowrap"
              >
                {isSubmitting ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Signing In...</span>
                  </>
                ) : (
                  <>
                    <LogIn className="w-4 h-4" />
                    <span>Sign In</span>
                  </>
                )}
              </button>
            </form>
          ) : (
            <form onSubmit={(e) => void handleRegisterSubmit(e)} className="space-y-4">
              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
                  Display Name
                </span>
                <input
                  type="text"
                  autoComplete="name"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="Your name"
                  maxLength={60}
                  required
                  className="w-full h-11 px-3.5 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm text-[#172033] dark:text-slate-100"
                />
              </label>

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
                  Email Address
                </span>
                <input
                  type="email"
                  autoComplete="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="learner@example.com"
                  required
                  className="w-full h-11 px-3.5 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm text-[#172033] dark:text-slate-100"
                />
              </label>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <label className="block space-y-1.5">
                  <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
                    Password
                  </span>
                  <div className="relative">
                    <input
                      type={showPassword ? 'text' : 'password'}
                      autoComplete="new-password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="At least 8 characters"
                      required
                      className="w-full h-11 pl-3.5 pr-11 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm text-[#172033] dark:text-slate-100"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((prev) => !prev)}
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                      className="absolute right-1 top-1/2 -translate-y-1/2 min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg text-[#64748B] hover:text-[#172033] dark:text-slate-400 dark:hover:text-slate-200"
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </label>

                <label className="block space-y-1.5">
                  <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
                    Confirm Password
                  </span>
                  <input
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Repeat password"
                    required
                    className="w-full h-11 px-3.5 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm text-[#172033] dark:text-slate-100"
                  />
                </label>
              </div>

              <p className="text-xs text-[#64748B] dark:text-slate-400">
                Use 8–128 characters with at least one letter and one number or symbol.
              </p>

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
                  Device Label
                </span>
                <input
                  type="text"
                  value={deviceName}
                  onChange={(e) => setDeviceName(e.target.value)}
                  maxLength={80}
                  className="w-full h-11 px-3.5 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm text-[#172033] dark:text-slate-100"
                />
              </label>

              <label className="flex items-center gap-2.5 text-xs text-[#64748B] dark:text-slate-400 cursor-pointer py-1">
                <input
                  type="checkbox"
                  checked={rememberMe}
                  onChange={(e) => setRememberMe(e.target.checked)}
                  className="w-4 h-4 rounded border-slate-300 text-[#2563EB]"
                />
                <span>Keep me signed in on this device ({Math.round(sessionTtlHours / 24)} days)</span>
              </label>

              <button
                type="submit"
                disabled={isSubmitting || !authReady}
                className="w-full min-h-[46px] inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-sm font-semibold shadow-sm shadow-blue-600/20 disabled:opacity-60 transition-colors whitespace-nowrap"
              >
                {isSubmitting ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Creating Account...</span>
                  </>
                ) : (
                  <>
                    <UserPlus className="w-4 h-4" />
                    <span>Create Account</span>
                  </>
                )}
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}

import {
  AlertTriangle,
  BookOpen,
  Captions,
  CheckCircle2,
  Cloud,
  CloudOff,
  Headphones,
  Home,
  LogIn,
  MessageSquare,
  Mic,
  Moon,
  RefreshCw,
  Settings,
  Sun,
  UserCircle2,
} from 'lucide-react';
import React from 'react';
import { useAuth } from '../../hooks/useAuth';
import { useNihongoStore } from '../../hooks/useNihongoStore';
import { useSync } from '../../hooks/useSync';
import { NavTab } from '../../types';
import { getSyncBadgeInfo } from '../sync/CloudSyncPanel';

const NAV_ITEMS: {
  id: NavTab;
  label: string;
  mobileLabel: string;
  icon: React.ComponentType<{ className?: string }>;
}[] = [
  { id: 'home', label: 'Home', mobileLabel: 'Home', icon: Home },
  { id: 'listening', label: 'Listening', mobileLabel: 'Listening', icon: Headphones },
  { id: 'practice', label: 'Practice', mobileLabel: 'Practice', icon: Mic },
  { id: 'vocabulary', label: 'Vocabulary', mobileLabel: 'Vocab', icon: BookOpen },
  { id: 'subtitles', label: 'Subtitle Studio', mobileLabel: 'Subtitles', icon: Captions },
  { id: 'kaiwa', label: 'AI Kaiwa', mobileLabel: 'AI Kaiwa', icon: MessageSquare },
];

export function AppShell({ children }: { children: React.ReactNode }) {
  const { activeTab, setActiveTab, settings, toggleTheme } = useNihongoStore();
  const { isAuthenticated, user, setAuthMode } = useAuth();
  const { diagnostics, isSyncing, syncNow } = useSync();
  const lockViewport = activeTab === 'listening';

  const syncBadge = getSyncBadgeInfo(
    diagnostics.status,
    diagnostics.pendingChangesCount,
    diagnostics.conflictCount
  );

  const handleQuickSyncClick = () => {
    if (!isAuthenticated) {
      setActiveTab('settings');
      return;
    }
    if (diagnostics.conflictCount > 0) {
      setActiveTab('settings');
      return;
    }
    void syncNow({ manual: true });
  };

  const renderSyncIcon = (sizeClass = 'w-[18px] h-[18px]') => {
    if (diagnostics.status === 'syncing' || isSyncing) {
      return <RefreshCw className={`${sizeClass} shrink-0 animate-spin text-[#2563EB] dark:text-[#38BDF8]`} />;
    }
    if (diagnostics.status === 'offline' || diagnostics.status === 'local-only') {
      return <CloudOff className={`${sizeClass} shrink-0`} />;
    }
    if (diagnostics.status === 'failed' || diagnostics.status === 'conflict') {
      return <AlertTriangle className={`${sizeClass} shrink-0 text-amber-500`} />;
    }
    if (diagnostics.status === 'synced') {
      return <CheckCircle2 className={`${sizeClass} shrink-0 text-emerald-600 dark:text-emerald-400`} />;
    }
    return <Cloud className={`${sizeClass} shrink-0 text-[#2563EB] dark:text-[#38BDF8]`} />;
  };

  const openAccountTab = () => {
    if (!isAuthenticated) {
      setAuthMode('login');
    }
    setActiveTab('account');
  };

  return (
    <div
      className={`${
        lockViewport ? 'h-dvh overflow-hidden' : 'min-h-screen'
      } bg-[#F5F8FF] dark:bg-[#080E1E] text-[#172033] dark:text-slate-100 flex flex-col md:flex-row`}
    >
      {/* Desktop Sidebar */}
      <aside className="hidden md:flex md:flex-col md:w-64 lg:w-72 md:fixed md:inset-y-0 md:left-0 bg-white dark:bg-[#0F172A] border-r border-slate-200/80 dark:border-slate-800/90 z-30">
        <div className="px-6 pt-7 pb-6 flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-[#2563EB] to-[#0EA5E9] flex items-center justify-center text-white font-jp font-bold text-lg shadow-sm shadow-blue-600/20 shrink-0">
            日
          </div>
          <div className="min-w-0">
            <span className="block text-base font-bold tracking-tight text-[#172033] dark:text-slate-100 whitespace-nowrap">
              Nihongo Studio
            </span>
            <span className="block text-xs text-[#64748B] dark:text-slate-400 truncate">
              Personal Japanese Workspace
            </span>
          </div>
        </div>

        <nav aria-label="Primary navigation" className="flex-1 px-3 space-y-1">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`w-full min-h-[44px] flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-sm font-medium transition-colors whitespace-nowrap ${
                  isActive
                    ? 'bg-[#2563EB] text-white shadow-sm shadow-blue-600/20'
                    : 'text-[#64748B] dark:text-slate-400 hover:bg-[#F5F8FF] dark:hover:bg-slate-800/70 hover:text-[#172033] dark:hover:text-slate-100'
                }`}
              >
                <Icon className="w-[18px] h-[18px] shrink-0" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="p-3 border-t border-slate-200/80 dark:border-slate-800/90 space-y-1.5">
          <button
            type="button"
            data-testid="sidebar-sync-status"
            onClick={handleQuickSyncClick}
            className="w-full min-h-[44px] flex items-center justify-between gap-2 px-3.5 py-2 rounded-xl text-xs font-medium bg-[#F5F8FF] dark:bg-slate-900/70 border border-slate-200/70 dark:border-slate-800 text-[#172033] dark:text-slate-200 hover:bg-blue-50/70 dark:hover:bg-slate-800 transition-colors"
          >
            <span className="flex items-center gap-2.5 min-w-0">
              {renderSyncIcon('w-4 h-4')}
              <span className="truncate">{syncBadge.label}</span>
            </span>
            <span className={`w-2 h-2 rounded-full shrink-0 ${syncBadge.dotClass}`} />
          </button>

          <button
            type="button"
            onClick={openAccountTab}
            className={`w-full min-h-[44px] flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-sm font-medium transition-colors whitespace-nowrap ${
              activeTab === 'account'
                ? 'bg-[#2563EB] text-white shadow-sm shadow-blue-600/20'
                : 'text-[#64748B] dark:text-slate-400 hover:bg-[#F5F8FF] dark:hover:bg-slate-800/70 hover:text-[#172033] dark:hover:text-slate-100'
            }`}
          >
            {isAuthenticated ? (
              <UserCircle2 className="w-[18px] h-[18px] shrink-0" />
            ) : (
              <LogIn className="w-[18px] h-[18px] shrink-0" />
            )}
            <span>{isAuthenticated ? 'Account' : 'Sign In'}</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('settings')}
            className={`w-full min-h-[44px] flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-sm font-medium transition-colors whitespace-nowrap ${
              activeTab === 'settings'
                ? 'bg-[#2563EB] text-white shadow-sm shadow-blue-600/20'
                : 'text-[#64748B] dark:text-slate-400 hover:bg-[#F5F8FF] dark:hover:bg-slate-800/70 hover:text-[#172033] dark:hover:text-slate-100'
            }`}
          >
            <Settings className="w-[18px] h-[18px] shrink-0" />
            <span>Settings</span>
          </button>

          <button
            type="button"
            onClick={toggleTheme}
            className="w-full min-h-[44px] flex items-center justify-between px-3.5 py-2.5 rounded-xl text-sm font-medium text-[#64748B] dark:text-slate-400 hover:bg-[#F5F8FF] dark:hover:bg-slate-800/70 hover:text-[#172033] dark:hover:text-slate-100 transition-colors"
          >
            <span className="flex items-center gap-3 whitespace-nowrap">
              {settings.theme === 'dark' ? (
                <Sun className="w-[18px] h-[18px] text-[#38BDF8] shrink-0" />
              ) : (
                <Moon className="w-[18px] h-[18px] shrink-0" />
              )}
              <span>{settings.theme === 'dark' ? 'Light Mode' : 'Dark Mode'}</span>
            </span>
          </button>

          <button
            type="button"
            onClick={openAccountTab}
            className="w-full text-left mt-2 pt-3 px-3.5 border-t border-slate-100 dark:border-slate-800/80 flex items-center gap-3 hover:opacity-85 transition-opacity"
          >
            <img
              src="/src/assets/images/avatar_learner_1797070436793.jpg"
              alt="Learner profile"
              referrerPolicy="no-referrer"
              className="w-9 h-9 rounded-full object-cover bg-blue-100 dark:bg-slate-800 shrink-0"
            />
            <div className="min-w-0">
              <p className="text-sm font-semibold text-[#172033] dark:text-slate-100 truncate">
                {user ? user.displayName : settings.learnerName}
              </p>
              <p className="text-xs text-[#64748B] dark:text-slate-400 truncate">
                {user ? user.email : `${settings.japaneseLevel} · Local`}
              </p>
            </div>
          </button>
        </div>
      </aside>

      {/* Mobile Non-Sticky Top Header (keeps mobile sticky height <= 15%) */}
      <header
        className={`md:hidden shrink-0 flex items-center justify-between px-3 ${
          lockViewport
            ? 'pt-2 pb-1 [@media(max-height:539px)]:py-0.5'
            : 'pt-4 pb-2'
        } bg-[#F5F8FF] dark:bg-[#080E1E]`}
      >
        <button
          type="button"
          onClick={() => setActiveTab('home')}
          className="flex items-center gap-2 min-h-[44px] min-w-0"
        >
          <div className="w-8 h-8 rounded-xl bg-gradient-to-br from-[#2563EB] to-[#0EA5E9] flex items-center justify-center text-white font-jp font-bold text-sm shadow-sm shadow-blue-600/20 shrink-0">
            日
          </div>
          <span className="text-[15px] font-bold tracking-tight text-[#172033] dark:text-slate-100 whitespace-nowrap truncate">
            Nihongo Studio
          </span>
        </button>

        <div className="flex items-center gap-0.5 shrink-0">
          <button
            type="button"
            data-testid="mobile-sync-status-btn"
            onClick={handleQuickSyncClick}
            aria-label={`Cloud Sync Status: ${syncBadge.label}`}
            className="relative min-h-[44px] min-w-[40px] flex items-center justify-center rounded-xl text-[#64748B] dark:text-slate-300 hover:bg-white dark:hover:bg-slate-800 transition-colors"
          >
            {renderSyncIcon('w-5 h-5')}
            <span
              className={`absolute top-2.5 right-2 w-2 h-2 rounded-full ring-2 ring-[#F5F8FF] dark:ring-[#080E1E] ${syncBadge.dotClass}`}
            />
          </button>
          <button
            type="button"
            onClick={openAccountTab}
            aria-label={isAuthenticated ? 'Account & Security' : 'Sign In or Create Account'}
            className={`min-h-[44px] min-w-[40px] flex items-center justify-center rounded-xl transition-colors ${
              activeTab === 'account'
                ? 'bg-[#2563EB] text-white'
                : 'text-[#64748B] dark:text-slate-300 hover:bg-white dark:hover:bg-slate-800'
            }`}
          >
            {isAuthenticated ? (
              <UserCircle2 className="w-5 h-5" />
            ) : (
              <LogIn className="w-5 h-5" />
            )}
          </button>
          <button
            type="button"
            onClick={toggleTheme}
            aria-label={settings.theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
            className="min-h-[44px] min-w-[40px] flex items-center justify-center rounded-xl text-[#64748B] dark:text-slate-300 hover:bg-white dark:hover:bg-slate-800 transition-colors"
          >
            {settings.theme === 'dark' ? <Sun className="w-5 h-5" /> : <Moon className="w-5 h-5" />}
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('settings')}
            aria-label="Open settings"
            className={`min-h-[44px] min-w-[40px] flex items-center justify-center rounded-xl transition-colors ${
              activeTab === 'settings'
                ? 'bg-[#2563EB] text-white'
                : 'text-[#64748B] dark:text-slate-300 hover:bg-white dark:hover:bg-slate-800'
            }`}
          >
            <Settings className="w-5 h-5" />
          </button>
        </div>
      </header>

      {/* Main Content Area */}
      <main
        className={
          lockViewport
            ? 'flex-1 min-h-0 flex flex-col overflow-hidden md:pl-64 lg:pl-72 pb-16 md:pb-0'
            : 'flex-1 md:pl-64 lg:pl-72 pb-24 md:pb-10'
        }
      >
        <div
          className={
            lockViewport
              ? 'flex-1 min-h-0 flex flex-col max-w-6xl w-full mx-auto px-3 sm:px-6 lg:px-8 py-1.5 md:py-4 overflow-hidden'
              : 'max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 py-4 md:py-8'
          }
        >
          {children}
        </div>
      </main>

      {/* Mobile Fixed Bottom Navigation Bar */}
      <nav
        aria-label="Mobile bottom navigation"
        className="md:hidden fixed bottom-0 left-0 right-0 z-40 bg-white/95 dark:bg-[#0F172A]/95 backdrop-blur-md border-t border-slate-200/80 dark:border-slate-800/90 pb-safe"
      >
        <div className="grid grid-cols-6 h-16 items-center">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-label={item.label}
                onClick={() => setActiveTab(item.id)}
                className={`relative h-full min-h-[44px] flex flex-col items-center justify-center gap-1 transition-colors ${
                  isActive
                    ? 'text-[#2563EB] dark:text-[#38BDF8]'
                    : 'text-[#64748B] dark:text-slate-400 hover:text-[#172033] dark:hover:text-slate-200'
                }`}
              >
                {isActive && (
                  <span className="absolute top-0 inset-x-3 h-0.5 rounded-full bg-[#2563EB] dark:bg-[#38BDF8]" />
                )}
                <Icon className="w-5 h-5 shrink-0" />
                <span className="text-[10px] font-medium tracking-tight whitespace-nowrap">
                  {item.mobileLabel}
                </span>
              </button>
            );
          })}
        </div>
      </nav>
    </div>
  );
}

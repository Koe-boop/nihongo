import { AlertCircle } from 'lucide-react';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { AppShell } from './components/layout/AppShell';
import { ToastContainer } from './components/ui/ToastContainer';
import { AuthView } from './features/auth/AuthView';
const HomeDashboard = lazy(() => import('./features/home/HomeDashboard').then((m) => ({ default: m.HomeDashboard })));
const KaiwaStudio = lazy(() => import('./features/kaiwa/KaiwaStudio').then((m) => ({ default: m.KaiwaStudio })));
const ListeningStudio = lazy(() => import('./features/listening/ListeningStudio').then((m) => ({ default: m.ListeningStudio })));
const PracticeHub = lazy(() => import('./features/practice/PracticeHub').then((m) => ({ default: m.PracticeHub })));
const SettingsPage = lazy(() => import('./features/settings/SettingsPage').then((m) => ({ default: m.SettingsPage })));
const SubtitleStudio = lazy(() => import('./features/subtitles/SubtitleStudio').then((m) => ({ default: m.SubtitleStudio })));
const VocabularyStudio = lazy(() => import('./features/vocabulary/VocabularyStudio').then((m) => ({ default: m.VocabularyStudio })));
import { AuthProvider, useAuth } from './hooks/useAuth';
import { NihongoStoreProvider, useNihongoStore } from './hooks/useNihongoStore';
import { SyncProvider } from './hooks/useSync';
import { ToastProvider } from './hooks/useToast';
import { LocalWorkspaceBinding, syncMetaDb } from './database/syncMetaDb';
const DataMigrationPanel = lazy(() => import('./components/sync/DataMigrationPanel').then((m) => ({ default: m.DataMigrationPanel })));

function WorkspaceRouter() {
  const { isReady, loadError, activeTab, setActiveTab } = useNihongoStore();
  const { setAuthMode, user, isAuthenticated, logout } = useAuth();
  const initialRouteSyncedRef = useRef(false);
  const [workspaceBinding, setWorkspaceBinding] = useState<LocalWorkspaceBinding | null>(null);
  const [workspaceBindingLoaded, setWorkspaceBindingLoaded] = useState(false);

  useEffect(() => {
    let active = true;
    const refreshBinding = () => {
      setWorkspaceBindingLoaded(false);
      void syncMetaDb.getWorkspaceBinding().then((binding) => {
        if (!active) return;
        setWorkspaceBinding(binding);
        setWorkspaceBindingLoaded(true);
      }).catch(() => {
        if (!active) return;
        setWorkspaceBinding(null);
        setWorkspaceBindingLoaded(true);
      });
    };
    refreshBinding();
    window.addEventListener('nihongo-workspace-binding-changed', refreshBinding);
    return () => { active = false; };
  }, [user?.id]);

  useEffect(() => {
    if (!isReady || typeof window === 'undefined') return;
    if (!initialRouteSyncedRef.current) {
      initialRouteSyncedRef.current = true;
      const path = window.location.pathname;
      if (path === '/login') {
        setAuthMode('login');
        setActiveTab('account');
        return;
      }
      if (path === '/register') {
        setAuthMode('register');
        setActiveTab('account');
        return;
      }
      if (path === '/account') {
        setActiveTab('account');
        return;
      }
    }

    const path = window.location.pathname;
    if (activeTab !== 'account' && (path === '/login' || path === '/register' || path === '/account')) {
      window.history.replaceState(null, '', '/');
    }
  }, [isReady, activeTab, setActiveTab, setAuthMode]);

  if (!isReady) {
    return (
      <div className="min-h-screen bg-[#F5F8FF] dark:bg-[#080E1E] flex items-center justify-center p-6">
        <div className="text-center space-y-3">
          <div className="w-12 h-12 mx-auto rounded-2xl bg-gradient-to-br from-[#2563EB] to-[#0EA5E9] flex items-center justify-center text-white font-jp font-bold text-xl shadow-md">
            日
          </div>
          <p className="text-sm font-medium text-[#64748B] dark:text-slate-400">
            Loading Nihongo Studio...
          </p>
        </div>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="min-h-screen bg-[#F5F8FF] dark:bg-[#080E1E] flex items-center justify-center p-6">
        <div className="max-w-md rounded-2xl bg-white dark:bg-[#0F172A] border border-red-200 dark:border-red-900 p-6 space-y-3 text-center">
          <AlertCircle className="w-8 h-8 text-red-600 mx-auto" />
          <h1 className="text-base font-semibold text-[#172033] dark:text-slate-100">
            Local Storage Error
          </h1>
          <p className="text-sm text-[#64748B] dark:text-slate-400">{loadError}</p>
        </div>
      </div>
    );
  }

  const mustGateWorkspace = (isAuthenticated && (!workspaceBindingLoaded || !workspaceBinding || workspaceBinding.ownerUserId !== user?.id || workspaceBinding.status !== 'ready')) || (!isAuthenticated && Boolean(workspaceBinding));
  if (mustGateWorkspace) {
    const assignedElsewhere = Boolean(workspaceBinding && isAuthenticated && workspaceBinding.ownerUserId !== user?.id);
    return (
      <AppShell>
        <div className="max-w-3xl mx-auto space-y-4 p-4">
          {assignedElsewhere ? (
            <section className="rounded-2xl border border-amber-300 bg-amber-50 p-6 text-slate-900 space-y-3">
              <h1 className="font-semibold">This local workspace belongs to another account</h1>
              <p className="text-sm">Its learning data is preserved and is unavailable to this account. Sign out to return to the guest workspace. Account switching on this browser is blocked until separate account-scoped local databases are implemented.</p>
              <button className="rounded-lg bg-slate-900 px-4 py-2 text-white" onClick={() => void logout()}>Sign out</button>
            </section>
          ) : !isAuthenticated && workspaceBinding ? (
            <section className="rounded-2xl border border-blue-200 bg-blue-50 p-5 text-sm text-slate-800 space-y-3">
              <p>This local workspace is assigned to an account. Sign in to access it. Signing out keeps its data preserved and inaccessible to guest mode.</p>
              <AuthView />
            </section>
          ) : (
            <section className="rounded-2xl border border-blue-200 bg-blue-50 p-5 text-sm text-slate-800">
              Your existing local learning workspace is in guest/legacy mode. It will remain unchanged and unavailable to cloud sync until you explicitly create a verified backup, complete the import assessment, and finish integrity verification.
            </section>
          )}
          {!assignedElsewhere && workspaceBindingLoaded && <Suspense fallback={<p className="text-sm text-slate-500">Loading data tools…</p>}><DataMigrationPanel /></Suspense>}
        </div>
      </AppShell>
    );
  }

  return (
    <AppShell>
      <Suspense fallback={<div className="p-6 text-center text-sm text-slate-500">Loading studio…</div>}>
        {activeTab === 'home' && <HomeDashboard />}
        {activeTab === 'listening' && <ListeningStudio />}
        {activeTab === 'practice' && <PracticeHub />}
        {activeTab === 'vocabulary' && <VocabularyStudio />}
        {activeTab === 'subtitles' && <SubtitleStudio />}
        {activeTab === 'kaiwa' && <KaiwaStudio />}
        {activeTab === 'settings' && <SettingsPage />}
        {activeTab === 'account' && <AuthView />}
      </Suspense>
    </AppShell>
  );
}

export default function App() {
  return (
    <ToastProvider>
      <AuthProvider>
        <NihongoStoreProvider>
          <SyncProvider>
            <WorkspaceRouter />
            <ToastContainer />
          </SyncProvider>
        </NihongoStoreProvider>
      </AuthProvider>
    </ToastProvider>
  );
}

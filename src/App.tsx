import { AlertCircle } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { AppShell } from './components/layout/AppShell';
import { ToastContainer } from './components/ui/ToastContainer';
import { AuthView } from './features/auth/AuthView';
import { HomeDashboard } from './features/home/HomeDashboard';
import { KaiwaStudio } from './features/kaiwa/KaiwaStudio';
import { ListeningStudio } from './features/listening/ListeningStudio';
import { PracticeHub } from './features/practice/PracticeHub';
import { SettingsPage } from './features/settings/SettingsPage';
import { SubtitleStudio } from './features/subtitles/SubtitleStudio';
import { VocabularyStudio } from './features/vocabulary/VocabularyStudio';
import { AuthProvider, useAuth } from './hooks/useAuth';
import { NihongoStoreProvider, useNihongoStore } from './hooks/useNihongoStore';
import { SyncProvider } from './hooks/useSync';
import { ToastProvider } from './hooks/useToast';
import { LocalWorkspaceBinding, syncMetaDb } from './database/syncMetaDb';
import { DataMigrationPanel } from './components/sync/DataMigrationPanel';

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
      <div className="min-h-screen bg-base flex items-center justify-center p-6">
        <div className="text-center space-y-3">
          <div className="w-12 h-12 mx-auto rounded-2xl bg-gradient-to-br from-accent to-accent-strong flex items-center justify-center text-white font-jp font-bold text-xl shadow-md">
            日
          </div>
          <p className="text-sm font-medium text-text-muted">
            Loading Nihongo Studio...
          </p>
        </div>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="min-h-screen bg-base flex items-center justify-center p-6">
        <div className="max-w-md rounded-2xl bg-surface border border-line p-6 space-y-3 text-center">
          <AlertCircle className="w-8 h-8 text-danger mx-auto" />
          <h1 className="text-base font-semibold text-text">
            Local Storage Error
          </h1>
          <p className="text-sm text-text-muted">{loadError}</p>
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
            <section className="rounded-2xl border border-warning/40 bg-warning-soft p-6 text-text space-y-3">
              <h1 className="font-semibold">This local workspace belongs to another account</h1>
              <p className="text-sm">Its learning data is preserved and is unavailable to this account. Sign out to return to the guest workspace. Account switching on this browser is blocked until separate account-scoped local databases are implemented.</p>
              <button className="rounded-lg bg-accent px-4 py-2 text-on-accent hover:bg-accent-strong hover:text-white dark:hover:text-on-accent transition-colors" onClick={() => void logout()}>Sign out</button>
            </section>
          ) : !isAuthenticated && workspaceBinding ? (
            <section className="rounded-2xl border border-accent/40 bg-accent/10 p-5 text-sm text-text space-y-3">
              <p>This local workspace is assigned to an account. Sign in to access it. Signing out keeps its data preserved and inaccessible to guest mode.</p>
              <AuthView />
            </section>
          ) : (
            <section className="rounded-2xl border border-accent/40 bg-accent/10 p-5 text-sm text-text">
              Your existing local learning workspace is in guest/legacy mode. It will remain unchanged and unavailable to cloud sync until you explicitly create a verified backup, complete the import assessment, and finish integrity verification.
            </section>
          )}
          {!assignedElsewhere && workspaceBindingLoaded && <DataMigrationPanel />}
        </div>
      </AppShell>
    );
  }

  return (
    <AppShell>
      {activeTab === 'home' && <HomeDashboard />}
      {activeTab === 'listening' && <ListeningStudio />}
      {activeTab === 'practice' && <PracticeHub />}
      {activeTab === 'vocabulary' && <VocabularyStudio />}
      {activeTab === 'subtitles' && <SubtitleStudio />}
      {activeTab === 'kaiwa' && <KaiwaStudio />}
      {activeTab === 'settings' && <SettingsPage />}
      {activeTab === 'account' && <AuthView />}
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

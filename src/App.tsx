import { useCallback, useEffect, useMemo, useState } from 'react';
import type { BootstrapPayload, PriorityToolKey, ScoredJobRecord } from './scanner/types';
import type { LiveScanProgress } from './server/liveScanner';
import { evaluateLiveJob } from './scanner/scoring';
import {
  STORAGE_KEYS,
  loadTrackingMap,
  saveTrackingMap,
  type TrackingStatus,
} from './utils/format';
import { TopBar, type NavTab } from './components/TopBar';
import { ShortlistView } from './components/ShortlistView';
import { EmployersView } from './components/EmployersView';
import { LauncherView } from './components/LauncherView';
import { CoverageView } from './components/CoverageView';
import { LogicView } from './components/LogicView';
import { RoleDrawer } from './components/RoleDrawer';
import { ScanModal } from './components/ScanModal';

const IDLE_PROGRESS: LiveScanProgress = {
  running: false,
  mode: null,
  started_at: null,
  current_phase: 'Idle',
  completed_steps: 0,
  total_steps: 6,
  live_observations: 0,
  last_error: null,
};

export default function App() {
  const [activeTab, setActiveTab] = useState<NavTab>('shortlist');
  const [data, setData] = useState<BootstrapPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tracking, setTracking] = useState<Record<string, TrackingStatus>>(() => loadTrackingMap());
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [scanModalOpen, setScanModalOpen] = useState(false);
  const [scanProgress, setScanProgress] = useState<LiveScanProgress>(IDLE_PROGRESS);
  const [isStaticHost, setIsStaticHost] = useState(false);
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEYS.theme);
      if (saved === 'dark' || saved === 'light') return saved;
    } catch {
      // Ignore storage access failures
    }
    return 'light';
  });

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    try {
      localStorage.setItem(STORAGE_KEYS.theme, theme);
    } catch {
      // Ignore storage failures
    }
  }, [theme]);

  const fetchBootstrap = useCallback(async () => {
    try {
      const resp = await fetch('/api/bootstrap');
      const contentType = resp.headers.get('content-type') || '';
      if (resp.ok && contentType.includes('application/json')) {
        const payload = (await resp.json()) as BootstrapPayload;
        setData(payload);
        setIsStaticHost(false);
        setError(null);
        return;
      }
      // Static GitHub Pages fallback
      const staticResp = await fetch('./data/bootstrap.json');
      if (!staticResp.ok) throw new Error(`HTTP ${staticResp.status}`);
      const payload = (await staticResp.json()) as BootstrapPayload;
      setData(payload);
      setIsStaticHost(true);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load scanner data');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchBootstrap();
  }, [fetchBootstrap]);

  // Poll scan progress while a live scan is running
  useEffect(() => {
    if (!scanProgress.running) return;
    const id = setInterval(async () => {
      try {
        const resp = await fetch('/api/scan/progress');
        if (!resp.ok) return;
        const p = (await resp.json()) as LiveScanProgress;
        setScanProgress(p);
        if (!p.running) {
          await fetchBootstrap();
        }
      } catch {
        // Ignore transient polling failures
      }
    }, 1200);
    return () => clearInterval(id);
  }, [scanProgress.running, fetchBootstrap]);

  const handleTrackingChange = useCallback((jobId: string, nextStatus: TrackingStatus) => {
    setTracking((prev) => {
      const updated = { ...prev };
      if (nextStatus === 'new') delete updated[jobId];
      else updated[jobId] = nextStatus;
      saveTrackingMap(updated);
      return updated;
    });
  }, []);

  const handleBulkTrackingChange = useCallback((jobIds: string[], nextStatus: TrackingStatus) => {
    setTracking((prev) => {
      const updated = { ...prev };
      for (const id of jobIds) {
        if (nextStatus === 'new') delete updated[id];
        else updated[id] = nextStatus;
      }
      saveTrackingMap(updated);
      return updated;
    });
  }, []);

  const handleStartScan = useCallback(async (mode: 'quick' | 'ats' | 'full') => {
    const resp = await fetch('/api/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode }),
    });
    const body = await resp.json();
    if (body.progress) {
      setScanProgress({ ...body.progress, running: true });
    }
  }, []);

  const handleRescore = useCallback(async () => {
    const resp = await fetch('/api/rescore', { method: 'POST' });
    if (resp.ok) {
      const payload = (await resp.json()) as BootstrapPayload;
      setData(payload);
    }
  }, []);

  const handleUpdateScoring = useCallback(
    async (patch: {
      remote_only?: boolean;
      tool_points?: Partial<Record<PriorityToolKey, number>>;
      threshold?: number;
    }) => {
      const resp = await fetch('/api/config/scoring', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (resp.ok) {
        const payload = (await resp.json()) as BootstrapPayload;
        setData(payload);
      }
    },
    []
  );

  const handleToggleSchedule = useCallback(
    async (enabled: boolean) => {
      const resp = await fetch('/api/schedule', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      if (resp.ok) {
        await fetchBootstrap();
      }
    },
    [fetchBootstrap]
  );

  const selectedJob: ScoredJobRecord | null = useMemo(() => {
    if (!data || !selectedJobId) return null;
    return data.jobs.find((j) => j.id === selectedJobId) || null;
  }, [data, selectedJobId]);

  const selectedLive = useMemo(() => {
    if (!selectedJob || !data) return null;
    return evaluateLiveJob(selectedJob, data.config.scoring);
  }, [selectedJob, data]);

  const qualifiedCount = useMemo(() => {
    if (!data) return 0;
    return data.jobs.filter((j) => !j.excluded && !j.closed && j.score).length;
  }, [data]);

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex flex-col">
      <TopBar
        activeTab={activeTab}
        onTabChange={setActiveTab}
        theme={theme}
        onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
        onOpenScanModal={() => setScanModalOpen(true)}
        isScanning={scanProgress.running}
        qualifiedCount={qualifiedCount}
      />

      <main className="flex-1 max-w-[1400px] w-full mx-auto px-4 sm:px-6 py-5">
        {loading ? (
          <div className="space-y-4 animate-pulse">
            <div className="h-24 rounded-lg bg-slate-200 dark:bg-slate-900" />
            <div className="grid grid-cols-5 gap-2">
              {Array.from({ length: 5 }).map((_, i) => (
                <div key={i} className="h-20 rounded-lg bg-slate-200 dark:bg-slate-900" />
              ))}
            </div>
            <div className="h-96 rounded-lg bg-slate-200 dark:bg-slate-900" />
          </div>
        ) : error || !data ? (
          <div className="p-8 rounded-lg border border-rose-200 dark:border-rose-900 bg-white dark:bg-slate-900 text-center">
            <h1 className="text-sm font-bold text-rose-700 dark:text-rose-400">
              Could not connect to scanner backend
            </h1>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">{error || 'No data returned.'}</p>
            <button
              type="button"
              onClick={() => void fetchBootstrap()}
              className="mt-4 h-8 px-4 rounded-md bg-emerald-700 text-white text-xs font-semibold"
            >
              Retry
            </button>
          </div>
        ) : (
          <>
            {activeTab === 'shortlist' && (
              <ShortlistView
                config={data.config}
                status={data.status}
                jobs={data.jobs}
                tracking={tracking}
                onBulkTrackingChange={handleBulkTrackingChange}
                onSelectJob={(job) => setSelectedJobId(job.id)}
              />
            )}
            {activeTab === 'employers' && (
              <EmployersView config={data.config} status={data.status} jobs={data.jobs} />
            )}
            {activeTab === 'launcher' && (
              <LauncherView config={data.config} status={data.status} />
            )}
            {activeTab === 'coverage' && <CoverageView status={data.status} />}
            {activeTab === 'logic' && (
              <LogicView
                config={data.config}
                status={data.status}
                onUpdateScoring={handleUpdateScoring}
                onToggleSchedule={handleToggleSchedule}
              />
            )}
          </>
        )}
      </main>

      {data && (
        <>
          <RoleDrawer
            job={selectedJob}
            liveTotal={selectedLive?.live_total ?? 0}
            liveFresh={selectedLive?.live_fresh ?? 0}
            liveBand={selectedLive?.live_band ?? null}
            liveExcluded={selectedLive?.live_excluded ?? null}
            ageHours={selectedLive?.age_hours ?? null}
            scoringConfig={data.config.scoring}
            verticals={data.config.verticals}
            trackingStatus={selectedJob ? tracking[selectedJob.id] || 'new' : 'new'}
            onTrackingChange={handleTrackingChange}
            onClose={() => setSelectedJobId(null)}
          />
          <ScanModal
            open={scanModalOpen}
            onClose={() => setScanModalOpen(false)}
            status={data.status}
            progress={scanProgress}
            isStaticHost={isStaticHost}
            onStartScan={handleStartScan}
            onRescore={handleRescore}
            onToggleSchedule={handleToggleSchedule}
          />
        </>
      )}
    </div>
  );
}

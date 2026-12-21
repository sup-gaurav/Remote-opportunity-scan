import { useCallback, useEffect, useMemo, useState } from 'react';
import type { BootstrapPayload, PriorityToolKey, ScoredJobRecord } from './scanner/types';
import type { LiveScanProgress } from './server/liveScanner';
import { evaluateLiveJob, resolveDirectApplyUrl } from './scanner/scoring';
import {
  STORAGE_KEYS,
  jobFingerprint,
  loadSkippedLog,
  loadTrackingMap,
  saveSkippedLog,
  saveTrackingMap,
  type SkippedJobEntry,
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
  const [skippedLog, setSkippedLog] = useState<SkippedJobEntry[]>(() => loadSkippedLog());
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

  // Derive effective tracking map so skipped jobs stay remembered by both ID and (company, title) fingerprint
  const effectiveTracking = useMemo(() => {
    const merged: Record<string, TrackingStatus> = { ...tracking };
    const skippedIds = new Set(skippedLog.map((e) => e.id).filter(Boolean));
    const skippedFps = new Set(skippedLog.map((e) => e.fingerprint).filter(Boolean));
    for (const entry of skippedLog) {
      if (entry.id && !merged[entry.id]) {
        merged[entry.id] = 'skipped';
      }
    }
    if (data) {
      for (const job of data.jobs) {
        const fp = jobFingerprint(job.company, job.title);
        if ((skippedIds.has(job.id) || skippedFps.has(fp)) && merged[job.id] !== 'applied' && merged[job.id] !== 'saved') {
          merged[job.id] = 'skipped';
        }
      }
    }
    return merged;
  }, [tracking, skippedLog, data]);

  // Backfill any previously skipped jobs from tracking into skippedLog when data loads
  useEffect(() => {
    if (!data) return;
    setSkippedLog((prev) => {
      const existingIds = new Set(prev.map((e) => e.id).filter(Boolean));
      const existingFps = new Set(prev.map((e) => e.fingerprint).filter(Boolean));
      const additions: SkippedJobEntry[] = [];
      const nowIso = new Date().toISOString();
      for (const job of data.jobs) {
        if (tracking[job.id] !== 'skipped') continue;
        const fp = jobFingerprint(job.company, job.title);
        if (existingIds.has(job.id) || existingFps.has(fp)) continue;
        existingIds.add(job.id);
        existingFps.add(fp);
        additions.push({
          id: job.id,
          fingerprint: fp,
          title: job.title,
          company: job.company,
          location: job.remote_label || job.location || '',
          apply_url: resolveDirectApplyUrl(job),
          skipped_at: nowIso,
        });
      }
      if (additions.length === 0) return prev;
      const next = [...additions, ...prev].slice(0, 500);
      saveSkippedLog(next);
      return next;
    });
  }, [data, tracking]);

  const handleBulkTrackingChange = useCallback(
    (jobIds: string[], nextStatus: TrackingStatus) => {
      if (jobIds.length === 0) return;
      const idSet = new Set(jobIds);
      const jobById = new Map((data?.jobs || []).map((j) => [j.id, j]));
      const touchedFps = new Set<string>();
      for (const id of jobIds) {
        const job = jobById.get(id);
        if (job) touchedFps.add(jobFingerprint(job.company, job.title));
      }

      setTracking((prev) => {
        const updated = { ...prev };
        for (const id of jobIds) {
          if (nextStatus === 'new') delete updated[id];
          else updated[id] = nextStatus;
        }
        if (nextStatus !== 'skipped' && touchedFps.size > 0 && data) {
          for (const job of data.jobs) {
            if (touchedFps.has(jobFingerprint(job.company, job.title)) && updated[job.id] === 'skipped') {
              if (nextStatus === 'new') delete updated[job.id];
              else updated[job.id] = nextStatus;
            }
          }
        }
        saveTrackingMap(updated);
        return updated;
      });

      setSkippedLog((prev) => {
        let next: SkippedJobEntry[];
        if (nextStatus === 'skipped') {
          const nowIso = new Date().toISOString();
          const newEntries: SkippedJobEntry[] = [];
          for (const id of jobIds) {
            const job = jobById.get(id);
            if (!job) continue;
            newEntries.push({
              id: job.id,
              fingerprint: jobFingerprint(job.company, job.title),
              title: job.title,
              company: job.company,
              location: job.remote_label || job.location || '',
              apply_url: resolveDirectApplyUrl(job),
              skipped_at: nowIso,
            });
          }
          const newFps = new Set(newEntries.map((e) => e.fingerprint));
          const remaining = prev.filter((e) => !idSet.has(e.id) && !newFps.has(e.fingerprint));
          next = [...newEntries, ...remaining].slice(0, 500);
        } else {
          next = prev.filter((e) => !idSet.has(e.id) && !touchedFps.has(e.fingerprint));
        }
        saveSkippedLog(next);
        return next;
      });
    },
    [data]
  );

  const handleTrackingChange = useCallback(
    (jobId: string, nextStatus: TrackingStatus) => {
      handleBulkTrackingChange([jobId], nextStatus);
    },
    [handleBulkTrackingChange]
  );

  const handleRestoreSkipped = useCallback(
    (entry: SkippedJobEntry) => {
      setSkippedLog((prev) => {
        const next = prev.filter(
          (e) => e.id !== entry.id && (!entry.fingerprint || e.fingerprint !== entry.fingerprint)
        );
        saveSkippedLog(next);
        return next;
      });
      setTracking((prev) => {
        const updated = { ...prev };
        if (entry.id && updated[entry.id] === 'skipped') delete updated[entry.id];
        if (entry.fingerprint && data) {
          for (const job of data.jobs) {
            if (
              jobFingerprint(job.company, job.title) === entry.fingerprint &&
              updated[job.id] === 'skipped'
            ) {
              delete updated[job.id];
            }
          }
        }
        saveTrackingMap(updated);
        return updated;
      });
    },
    [data]
  );

  const handleClearSkippedLog = useCallback(() => {
    setSkippedLog([]);
    saveSkippedLog([]);
    setTracking((prev) => {
      const updated = { ...prev };
      for (const [id, st] of Object.entries(updated)) {
        if (st === 'skipped') delete updated[id];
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
                tracking={effectiveTracking}
                skippedLog={skippedLog}
                onTrackingChange={handleTrackingChange}
                onBulkTrackingChange={handleBulkTrackingChange}
                onRestoreSkipped={handleRestoreSkipped}
                onClearSkippedLog={handleClearSkippedLog}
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
            trackingStatus={selectedJob ? effectiveTracking[selectedJob.id] || 'new' : 'new'}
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

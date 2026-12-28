import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BootstrapPayload, PriorityToolKey, ScoredJobRecord } from './scanner/types';
import type { LiveScanProgress } from './server/liveScanner';
import { evaluateLiveJob, normalizeSourceUrl, resolveDirectApplyUrl } from './scanner/scoring';
import {
  STORAGE_KEYS,
  applyMarkChange,
  computeSharedUrls,
  jobFingerprint,
  jobMarkFingerprints,
  loadMarkFps,
  loadSkippedLog,
  loadTrackingMap,
  saveMarkFps,
  saveSkippedLog,
  saveTrackingMap,
  syncMarksWithJobs,
  type SkippedJobEntry,
  type TrackingStatus,
} from './utils/format';
import { TopBar, type NavTab, type ScanBadgeInfo } from './components/TopBar';
import { ShortlistView } from './components/ShortlistView';
import { EmployersView } from './components/EmployersView';
import { LauncherView } from './components/LauncherView';
import { CoverageView } from './components/CoverageView';
import { LogicView } from './components/LogicView';
import { Redo2, Undo2, X } from 'lucide-react';
import { RoleDrawer } from './components/RoleDrawer';
import { ScanModal } from './components/ScanModal';
import { CommandPalette } from './components/CommandPalette';
import { ShortcutHelpModal } from './components/ShortcutHelpModal';
import {
  WORKSPACE_STORAGE_KEY,
  loadWorkspaceState,
  normalizeCompanyMuteKey,
  recordActivity,
  saveWorkspaceState,
  stableRoleKey,
  type SavedFilterPreset,
  type WorkspaceState,
} from './utils/workspaceStore';

interface UndoSnapshot {
  label: string;
  tracking: Record<string, TrackingStatus>;
  markFps: Record<string, TrackingStatus>;
  skippedLog: SkippedJobEntry[];
  workspace: WorkspaceState;
}

const DEFAULT_GH_REPO = { owner: 'sup-gaurav', repo: 'Remote-opportunity-scan' };

function detectGitHubRepo(): { owner: string; repo: string } {
  try {
    const host = window.location.hostname.toLowerCase();
    if (host.endsWith('.github.io')) {
      const owner = host.replace(/\.github\.io$/, '');
      const seg = window.location.pathname.split('/').filter(Boolean)[0];
      if (owner && seg) return { owner, repo: seg };
    }
  } catch {
    // Fall back to default repository
  }
  return DEFAULT_GH_REPO;
}

interface GhWorkflowRun {
  id: number;
  status: string;
  conclusion: string | null;
  run_started_at?: string;
  created_at?: string;
  updated_at?: string;
  html_url?: string;
}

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
  const [markFps, setMarkFps] = useState<Record<string, TrackingStatus>>(() => loadMarkFps());
  const [skippedLog, setSkippedLog] = useState<SkippedJobEntry[]>(() => loadSkippedLog());
  const [workspace, setWorkspace] = useState<WorkspaceState>(() => loadWorkspaceState());
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [scanModalOpen, setScanModalOpen] = useState(false);
  const [commandOpen, setCommandOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [pendingPreset, setPendingPreset] = useState<{ preset: SavedFilterPreset; nonce: number } | null>(null);
  const [externalSearch, setExternalSearch] = useState<{ query: string; nonce: number } | null>(null);
  const [undoStack, setUndoStack] = useState<UndoSnapshot[]>([]);
  const [redoStack, setRedoStack] = useState<UndoSnapshot[]>([]);
  const [toast, setToast] = useState<{ message: string; canUndo: boolean; canRedo: boolean } | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [scanProgress, setScanProgress] = useState<LiveScanProgress>(IDLE_PROGRESS);
  const [ghScan, setGhScan] = useState<ScanBadgeInfo | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isStaticHost, setIsStaticHost] = useState(false);
  const wasGhRunningRef = useRef(false);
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

  const fetchBootstrap = useCallback(async (bustCache = false) => {
    try {
      const resp = await fetch(bustCache ? `/api/bootstrap?t=${Date.now()}` : '/api/bootstrap');
      const contentType = resp.headers.get('content-type') || '';
      if (resp.ok && contentType.includes('application/json')) {
        const payload = (await resp.json()) as BootstrapPayload;
        setData(payload);
        setIsStaticHost(false);
        setError(null);
        return;
      }
      // Static GitHub Pages fallback
      const staticUrl = bustCache ? `./data/bootstrap.json?t=${Date.now()}` : './data/bootstrap.json';
      const staticResp = await fetch(staticUrl);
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

  const pollGitHubActions = useCallback(async () => {
    try {
      const { owner, repo } = detectGitHubRepo();
      const resp = await fetch(
        `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/scan.yml/runs?per_page=10`,
        {
          cache: 'no-store',
          headers: { Accept: 'application/vnd.github+json' },
        }
      );
      if (!resp.ok) return;
      const body = (await resp.json()) as { workflow_runs?: GhWorkflowRun[] };
      const runs = Array.isArray(body.workflow_runs) ? body.workflow_runs : [];
      if (runs.length === 0) return;

      const ACTIVE_STATES = new Set(['in_progress', 'queued', 'waiting', 'pending', 'requested']);
      const activeRun = runs.find((r) => ACTIVE_STATES.has(r.status));
      // Ignore manually cancelled runs so the left-hand status always reflects a real scan result
      const completedRun = runs.find(
        (r) => r.status === 'completed' && r.conclusion !== 'cancelled'
      );

      let lastStatus: ScanBadgeInfo['lastStatus'] = 'unknown';
      if (completedRun) {
        if (completedRun.conclusion === 'success') lastStatus = 'success';
        else if (completedRun.conclusion === 'failure') lastStatus = 'failure';
        else lastStatus = 'partial';
      }

      const isRunningNow = Boolean(activeRun);
      setGhScan({
        running: isRunningNow,
        startedAt: activeRun?.run_started_at || activeRun?.created_at || null,
        lastFinishedAt: completedRun?.updated_at || completedRun?.run_started_at || null,
        lastStatus,
        viewUrl: activeRun?.html_url || completedRun?.html_url || null,
      });

      if (wasGhRunningRef.current && !isRunningNow) {
        void fetchBootstrap(true);
      }
      wasGhRunningRef.current = isRunningNow;
    } catch {
      // Ignore network/rate-limit errors; UI falls back to data.status
    }
  }, [fetchBootstrap]);

  useEffect(() => {
    void fetchBootstrap();
    void pollGitHubActions();
  }, [fetchBootstrap, pollGitHubActions]);

  // Adaptive polling for GitHub Actions scan status (15s while running, 45s while idle)
  // plus immediate re-check whenever user focuses/returns to the tab.
  useEffect(() => {
    const intervalMs = ghScan?.running ? 15_000 : 45_000;
    const id = setInterval(() => {
      if (document.hidden) return;
      void pollGitHubActions();
    }, intervalMs);
    const onFocusOrVisible = () => {
      if (!document.hidden) void pollGitHubActions();
    };
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);
    return () => {
      clearInterval(id);
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
    };
  }, [ghScan?.running, pollGitHubActions]);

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

  // Cross-tab synchronization for marks, mark_fps, and skippedLog
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === STORAGE_KEYS.tracking) {
        setTracking(loadTrackingMap());
      } else if (e.key === STORAGE_KEYS.markFps) {
        setMarkFps(loadMarkFps());
      } else if (e.key === STORAGE_KEYS.skippedLog) {
        setSkippedLog(loadSkippedLog());
      } else if (e.key === WORKSPACE_STORAGE_KEY) {
        setWorkspace(loadWorkspaceState());
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  // Sync marks and mark_fps whenever jobs load or reload
  useEffect(() => {
    if (!data) return;
    const synced = syncMarksWithJobs(tracking, markFps, data.jobs);
    if (synced.changed) {
      setTracking(synced.marks);
      setMarkFps(synced.markFps);
      saveTrackingMap(synced.marks);
      saveMarkFps(synced.markFps);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  // Derive effective tracking map combining ID marks, cross-scan mark_fps (role_key, alt_ids, non-shared url), and skippedLog
  const effectiveTracking = useMemo(() => {
    const merged: Record<string, TrackingStatus> = { ...tracking };
    const skippedIds = new Set<string>();
    const skippedRoleKeys = new Set<string>();
    const skippedFps = new Set<string>();
    for (const entry of skippedLog) {
      if (entry.id) {
        skippedIds.add(entry.id);
        if (!merged[entry.id]) merged[entry.id] = 'skipped';
      }
      for (const aid of entry.alt_ids || []) {
        if (aid) skippedIds.add(aid);
      }
      if (entry.role_key) skippedRoleKeys.add(entry.role_key);
      if (entry.fingerprint) skippedFps.add(entry.fingerprint);
    }
    if (data) {
      const sharedUrls = computeSharedUrls(data.jobs);
      for (const job of data.jobs) {
        const jobFps = jobMarkFingerprints(job, sharedUrls);
        let resolved: TrackingStatus = merged[job.id] || 'new';
        for (const fp of jobFps) {
          const hit = markFps[fp];
          if (hit === 'applied') {
            resolved = 'applied';
            break;
          }
          if (hit === 'skipped' && resolved !== 'applied') {
            resolved = 'skipped';
          } else if (hit === 'saved' && resolved === 'new') {
            resolved = 'saved';
          }
        }
        const matchesSkippedLog =
          skippedIds.has(job.id) ||
          (job.alt_ids || []).some((aid) => skippedIds.has(aid)) ||
          Boolean(job.role_key && skippedRoleKeys.has(job.role_key)) ||
          skippedFps.has(jobFingerprint(job.company, job.title));
        if (matchesSkippedLog && resolved !== 'applied' && resolved !== 'saved') {
          resolved = 'skipped';
        }
        if (resolved !== 'new') {
          merged[job.id] = resolved;
        }
      }
    }
    return merged;
  }, [tracking, markFps, skippedLog, data]);

  // Backfill any previously skipped jobs from tracking into skippedLog when data loads
  useEffect(() => {
    if (!data) return;
    setSkippedLog((prev) => {
      const existingIds = new Set<string>();
      const existingRoleKeys = new Set<string>();
      const existingUrls = new Set<string>();
      const existingFps = new Set<string>();
      const sharedUrls = computeSharedUrls(data.jobs);
      for (const e of prev) {
        if (e.id) existingIds.add(e.id);
        for (const aid of e.alt_ids || []) if (aid) existingIds.add(aid);
        if (e.role_key) existingRoleKeys.add(e.role_key);
        if (e.fingerprint) existingFps.add(e.fingerprint);
        const nu = normalizeSourceUrl(e.apply_url);
        if (nu && !sharedUrls.has(nu)) existingUrls.add(nu);
      }
      const additions: SkippedJobEntry[] = [];
      const nowIso = new Date().toISOString();
      for (const job of data.jobs) {
        if (effectiveTracking[job.id] !== 'skipped') continue;
        const fp = jobFingerprint(job.company, job.title);
        const jobNormUrl = normalizeSourceUrl(resolveDirectApplyUrl(job));
        const alreadyLogged =
          existingIds.has(job.id) ||
          (job.alt_ids || []).some((aid) => existingIds.has(aid)) ||
          Boolean(job.role_key && existingRoleKeys.has(job.role_key)) ||
          Boolean(jobNormUrl && !sharedUrls.has(jobNormUrl) && existingUrls.has(jobNormUrl)) ||
          existingFps.has(fp);
        if (alreadyLogged) continue;
        existingIds.add(job.id);
        for (const aid of job.alt_ids || []) if (aid) existingIds.add(aid);
        if (job.role_key) existingRoleKeys.add(job.role_key);
        if (jobNormUrl && !sharedUrls.has(jobNormUrl)) existingUrls.add(jobNormUrl);
        existingFps.add(fp);
        additions.push({
          id: job.id,
          fingerprint: fp,
          role_key: job.role_key,
          alt_ids: job.alt_ids || [],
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
  }, [data, effectiveTracking]);

  const showToast = useCallback((message: string, canUndo = true, canRedo = false) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast({ message, canUndo, canRedo });
    toastTimerRef.current = setTimeout(() => setToast(null), 5000);
  }, []);

  const pushUndoSnapshot = useCallback(
    (label: string) => {
      const snap: UndoSnapshot = {
        label,
        tracking: { ...tracking },
        markFps: { ...markFps },
        skippedLog: skippedLog.map((e) => ({ ...e })),
        workspace,
      };
      setUndoStack((prev) => [snap, ...prev].slice(0, 30));
      setRedoStack([]);
    },
    [tracking, markFps, skippedLog, workspace]
  );

  const handleUpdateWorkspace = useCallback(
    (updater: (prev: WorkspaceState) => WorkspaceState) => {
      setWorkspace((prev) => {
        const next = updater(prev);
        saveWorkspaceState(next);
        return next;
      });
    },
    []
  );

  const handleUndo = useCallback(() => {
    setUndoStack((prev) => {
      if (prev.length === 0) return prev;
      const [latest, ...rest] = prev;
      const currentSnap: UndoSnapshot = {
        label: latest.label,
        tracking: { ...tracking },
        markFps: { ...markFps },
        skippedLog: skippedLog.map((e) => ({ ...e })),
        workspace,
      };
      setRedoStack((r) => [currentSnap, ...r].slice(0, 30));
      setTracking(latest.tracking);
      setMarkFps(latest.markFps);
      setSkippedLog(latest.skippedLog);
      setWorkspace(latest.workspace);
      saveTrackingMap(latest.tracking);
      saveMarkFps(latest.markFps);
      saveSkippedLog(latest.skippedLog);
      saveWorkspaceState(latest.workspace);
      showToast(`Undid: ${latest.label}`, rest.length > 0, true);
      return rest;
    });
  }, [tracking, markFps, skippedLog, workspace, showToast]);

  const handleRedo = useCallback(() => {
    setRedoStack((prev) => {
      if (prev.length === 0) return prev;
      const [nextSnap, ...rest] = prev;
      const currentSnap: UndoSnapshot = {
        label: nextSnap.label,
        tracking: { ...tracking },
        markFps: { ...markFps },
        skippedLog: skippedLog.map((e) => ({ ...e })),
        workspace,
      };
      setUndoStack((u) => [currentSnap, ...u].slice(0, 30));
      setTracking(nextSnap.tracking);
      setMarkFps(nextSnap.markFps);
      setSkippedLog(nextSnap.skippedLog);
      setWorkspace(nextSnap.workspace);
      saveTrackingMap(nextSnap.tracking);
      saveMarkFps(nextSnap.markFps);
      saveSkippedLog(nextSnap.skippedLog);
      saveWorkspaceState(nextSnap.workspace);
      showToast(`Redid: ${nextSnap.label}`, true, rest.length > 0);
      return rest;
    });
  }, [tracking, markFps, skippedLog, workspace, showToast]);

  const handleBulkTrackingChange = useCallback(
    (jobIds: string[], nextStatus: TrackingStatus) => {
      if (jobIds.length === 0) return;
      const jobsList = data?.jobs || [];
      const jobById = new Map(jobsList.map((j) => [j.id, j]));
      const label =
        jobIds.length === 1
          ? `Mark "${jobById.get(jobIds[0])?.title || 'role'}" ${nextStatus}`
          : `Mark ${jobIds.length} roles ${nextStatus}`;
      pushUndoSnapshot(label);
      const idSet = new Set<string>(jobIds);
      const touchedFps = new Set<string>();
      const touchedRoleKeys = new Set<string>();
      for (const id of jobIds) {
        const job = jobById.get(id);
        if (!job) continue;
        for (const aid of job.alt_ids || []) idSet.add(aid);
        touchedFps.add(jobFingerprint(job.company, job.title));
        if (job.role_key) touchedRoleKeys.add(job.role_key);
      }

      const updated = applyMarkChange(tracking, markFps, jobsList, jobIds, nextStatus);
      setTracking(updated.marks);
      setMarkFps(updated.markFps);
      saveTrackingMap(updated.marks);
      saveMarkFps(updated.markFps);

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
              role_key: job.role_key,
              alt_ids: job.alt_ids || [],
              title: job.title,
              company: job.company,
              location: job.remote_label || job.location || '',
              apply_url: resolveDirectApplyUrl(job),
              skipped_at: nowIso,
            });
          }
          const newFps = new Set(newEntries.map((e) => e.fingerprint));
          const newRks = new Set(newEntries.map((e) => e.role_key).filter(Boolean));
          const remaining = prev.filter(
            (e) => !idSet.has(e.id) && !newFps.has(e.fingerprint) && !(e.role_key && newRks.has(e.role_key))
          );
          next = [...newEntries, ...remaining].slice(0, 500);
        } else {
          next = prev.filter(
            (e) =>
              !idSet.has(e.id) &&
              !(e.alt_ids || []).some((aid) => idSet.has(aid)) &&
              !touchedFps.has(e.fingerprint) &&
              !(e.role_key && touchedRoleKeys.has(e.role_key))
          );
        }
        saveSkippedLog(next);
        return next;
      });
      handleUpdateWorkspace((prev) => recordActivity(prev, nextStatus, label));
      showToast(label, true, false);
    },
    [data, tracking, markFps, pushUndoSnapshot, handleUpdateWorkspace, showToast]
  );

  // Global keyboard shortcuts: Ctrl/Cmd+K (Command Palette), Ctrl/Cmd+Z (Undo/Redo), ? (Shortcuts)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase() || '';
      const inEditable = tag === 'input' || tag === 'textarea' || tag === 'select' || Boolean(target?.isContentEditable);

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCommandOpen((v) => !v);
        return;
      }
      if (inEditable) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        if (e.shiftKey) {
          if (redoStack.length > 0) {
            e.preventDefault();
            handleRedo();
          }
        } else if (undoStack.length > 0) {
          e.preventDefault();
          handleUndo();
        }
        return;
      }
      if (e.key === '?' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (!document.querySelector('dialog[open]')) {
          e.preventDefault();
          setShortcutsOpen(true);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleUndo, handleRedo, undoStack.length, redoStack.length]);

  const handleTogglePin = useCallback(
    (job: ScoredJobRecord) => {
      const rk = stableRoleKey(job);
      const isPinned = workspace.pinnedRoleKeys.includes(rk);
      pushUndoSnapshot(isPinned ? `Unpin ${job.title}` : `Pin ${job.title}`);
      handleUpdateWorkspace((prev) => {
        const nextPins = isPinned
          ? prev.pinnedRoleKeys.filter((k) => k !== rk)
          : [rk, ...prev.pinnedRoleKeys];
        return recordActivity(
          { ...prev, pinnedRoleKeys: nextPins },
          isPinned ? 'unpin' : 'pin',
          `${isPinned ? 'Unpinned' : 'Pinned'}: ${job.title}`,
          { jobId: job.id, roleKey: rk }
        );
      });
      showToast(isPinned ? `Unpinned ${job.title}` : `Pinned ${job.title}`);
    },
    [workspace.pinnedRoleKeys, pushUndoSnapshot, handleUpdateWorkspace, showToast]
  );

  const handleMuteCompany = useCallback(
    (company: string) => {
      const key = normalizeCompanyMuteKey(company);
      if (!key) return;
      pushUndoSnapshot(`Mute ${company}`);
      handleUpdateWorkspace((prev) => {
        if (prev.mutedCompanies.includes(key)) return prev;
        const next = {
          ...prev,
          mutedCompanies: [...prev.mutedCompanies, key],
          mutedCompanyLabels: { ...prev.mutedCompanyLabels, [key]: company },
        };
        return recordActivity(next, 'mute', `Muted company: ${company}`);
      });
      showToast(`Muted ${company}`);
    },
    [pushUndoSnapshot, handleUpdateWorkspace, showToast]
  );

  const handleUnmuteCompany = useCallback(
    (key: string) => {
      handleUpdateWorkspace((prev) => {
        const label = prev.mutedCompanyLabels[key] || key;
        const nextLabels = { ...prev.mutedCompanyLabels };
        delete nextLabels[key];
        const next = {
          ...prev,
          mutedCompanies: prev.mutedCompanies.filter((k) => k !== key),
          mutedCompanyLabels: nextLabels,
        };
        return recordActivity(next, 'unmute', `Unmuted company: ${label}`);
      });
    },
    [handleUpdateWorkspace]
  );

  const handleSaveNote = useCallback(
    (roleKey: string, text: string) => {
      const trimmed = text.trim();
      handleUpdateWorkspace((prev) => {
        const nextNotes = { ...prev.notes };
        if (!trimmed) {
          delete nextNotes[roleKey];
        } else {
          nextNotes[roleKey] = { text: trimmed, updatedAt: new Date().toISOString() };
        }
        return recordActivity(
          { ...prev, notes: nextNotes },
          'note',
          trimmed ? `Updated note on ${roleKey}` : `Cleared note on ${roleKey}`,
          { roleKey }
        );
      });
    },
    [handleUpdateWorkspace]
  );

  const handleToggleTag = useCallback(
    (roleKey: string, tag: string) => {
      handleUpdateWorkspace((prev) => {
        const current = prev.tags[roleKey] || [];
        const exists = current.includes(tag);
        const nextList = exists ? current.filter((t) => t !== tag) : [...current, tag];
        const nextTags = { ...prev.tags };
        if (nextList.length === 0) delete nextTags[roleKey];
        else nextTags[roleKey] = nextList;
        return recordActivity(
          { ...prev, tags: nextTags },
          'tag',
          `${exists ? 'Removed' : 'Added'} tag "${tag}"`,
          { roleKey }
        );
      });
    },
    [handleUpdateWorkspace]
  );

  const handleAddCustomTag = useCallback(
    (roleKey: string, rawTag: string) => {
      const tag = rawTag.trim().slice(0, 28);
      if (!tag) return;
      handleUpdateWorkspace((prev) => {
        const catalog = prev.customTagCatalog.includes(tag)
          ? prev.customTagCatalog
          : [...prev.customTagCatalog, tag];
        const current = prev.tags[roleKey] || [];
        const nextList = current.includes(tag) ? current : [...current, tag];
        return recordActivity(
          {
            ...prev,
            customTagCatalog: catalog,
            tags: { ...prev.tags, [roleKey]: nextList },
          },
          'tag',
          `Tagged role with "${tag}"`,
          { roleKey }
        );
      });
    },
    [handleUpdateWorkspace]
  );

  const handleTrackingChange = useCallback(
    (jobId: string, nextStatus: TrackingStatus) => {
      handleBulkTrackingChange([jobId], nextStatus);
    },
    [handleBulkTrackingChange]
  );

  const handleRestoreSkipped = useCallback(
    (entry: SkippedJobEntry) => {
      pushUndoSnapshot(`Restore "${entry.title}"`);
      const jobsList = data?.jobs || [];
      const restoreIds = new Set<string>([entry.id, ...(entry.alt_ids || [])].filter(Boolean));
      for (const job of jobsList) {
        if (
          restoreIds.has(job.id) ||
          (job.alt_ids || []).some((aid) => restoreIds.has(aid)) ||
          (entry.role_key && job.role_key === entry.role_key) ||
          (entry.fingerprint && jobFingerprint(job.company, job.title) === entry.fingerprint)
        ) {
          restoreIds.add(job.id);
        }
      }

      const updated = applyMarkChange(tracking, markFps, jobsList, Array.from(restoreIds), 'new');
      setTracking(updated.marks);
      setMarkFps(updated.markFps);
      saveTrackingMap(updated.marks);
      saveMarkFps(updated.markFps);

      setSkippedLog((prev) => {
        const next = prev.filter(
          (e) =>
            !restoreIds.has(e.id) &&
            !(entry.role_key && e.role_key === entry.role_key) &&
            (!entry.fingerprint || e.fingerprint !== entry.fingerprint)
        );
        saveSkippedLog(next);
        return next;
      });
      const restoreLabel = `Restored "${entry.title}"`;
      handleUpdateWorkspace((prev) => recordActivity(prev, 'restore', restoreLabel, { jobId: entry.id, roleKey: entry.role_key }));
      showToast(restoreLabel, true, false);
    },
    [data, tracking, markFps, pushUndoSnapshot, handleUpdateWorkspace, showToast]
  );

  const handleClearSkippedLog = useCallback(() => {
    setSkippedLog([]);
    saveSkippedLog([]);
    const nextMarks = { ...tracking };
    for (const [id, st] of Object.entries(nextMarks)) {
      if (st === 'skipped') delete nextMarks[id];
    }
    const nextFps = { ...markFps };
    for (const [fp, st] of Object.entries(nextFps)) {
      if (st === 'skipped') delete nextFps[fp];
    }
    setTracking(nextMarks);
    setMarkFps(nextFps);
    saveTrackingMap(nextMarks);
    saveMarkFps(nextFps);
  }, [tracking, markFps]);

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
      credit_threshold?: number;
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
    const nowMs = Date.now();
    return data.jobs.filter((j) => {
      if (j.closed || !j.score) return false;
      const live = evaluateLiveJob(j, data.config.scoring, nowMs);
      if (live.live_excluded) return false;
      const st = effectiveTracking[j.id] || 'new';
      return st !== 'skipped' && st !== 'applied';
    }).length;
  }, [data, effectiveTracking]);

  const scanBadge: ScanBadgeInfo = useMemo(() => {
    if (scanProgress.running) {
      return {
        running: true,
        startedAt: scanProgress.started_at,
        lastFinishedAt: ghScan?.lastFinishedAt || data?.status.finished || null,
        lastStatus: ghScan?.lastStatus || 'unknown',
        viewUrl: null,
      };
    }
    if (ghScan) {
      return {
        running: ghScan.running,
        startedAt: ghScan.startedAt,
        lastFinishedAt: ghScan.lastFinishedAt || data?.status.finished || null,
        lastStatus: ghScan.lastStatus !== 'unknown' ? ghScan.lastStatus : data?.status.state === 'complete' ? 'success' : 'unknown',
        viewUrl: ghScan.viewUrl,
      };
    }
    const fallbackStatus: ScanBadgeInfo['lastStatus'] =
      data?.status.state === 'complete'
        ? 'success'
        : data?.status.state === 'failed'
          ? 'failure'
          : data?.status.state === 'partial'
            ? 'partial'
            : 'unknown';
    return {
      running: false,
      startedAt: null,
      lastFinishedAt: data?.status.finished || data?.status.started || null,
      lastStatus: fallbackStatus,
      viewUrl: null,
    };
  }, [scanProgress, ghScan, data]);

  const isAnyScanning = scanProgress.running || scanBadge.running;

  const handleOpenScanOrRefresh = useCallback(async () => {
    setIsRefreshing(true);
    try {
      await Promise.all([
        pollGitHubActions(),
        fetchBootstrap(true),
        new Promise((r) => setTimeout(r, 500)),
      ]);
    } finally {
      setIsRefreshing(false);
    }
    setScanModalOpen(true);
  }, [pollGitHubActions, fetchBootstrap]);

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex flex-col">
      <TopBar
        activeTab={activeTab}
        onTabChange={setActiveTab}
        theme={theme}
        onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
        onOpenScanModal={() => void handleOpenScanOrRefresh()}
        onOpenCommandPalette={() => setCommandOpen(true)}
        isScanning={isAnyScanning}
        isRefreshing={isRefreshing}
        scanBadge={scanBadge}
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
                workspace={workspace}
                onUpdateWorkspace={handleUpdateWorkspace}
                onMuteCompany={handleMuteCompany}
                onUnmuteCompany={handleUnmuteCompany}
                onTogglePin={handleTogglePin}
                pendingPreset={pendingPreset}
                externalSearch={externalSearch}
                onOpenShortcuts={() => setShortcutsOpen(true)}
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
            {activeTab === 'coverage' && <CoverageView status={data.status} employers={data.config.employers} />}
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
            allJobs={data.jobs}
            liveTotal={selectedLive?.live_total ?? 0}
            liveFresh={selectedLive?.live_fresh ?? 0}
            liveBand={selectedLive?.live_band ?? null}
            liveExcluded={selectedLive?.live_excluded ?? null}
            ageHours={selectedLive?.age_hours ?? null}
            scoringConfig={data.config.scoring}
            verticals={data.config.verticals}
            trackingStatus={selectedJob ? effectiveTracking[selectedJob.id] || 'new' : 'new'}
            pinned={selectedJob ? workspace.pinnedRoleKeys.includes(stableRoleKey(selectedJob)) : false}
            note={selectedJob ? workspace.notes[stableRoleKey(selectedJob)] || null : null}
            tags={selectedJob ? workspace.tags[stableRoleKey(selectedJob)] || [] : []}
            tagCatalog={workspace.customTagCatalog}
            onTrackingChange={handleTrackingChange}
            onTogglePin={handleTogglePin}
            onMuteCompany={handleMuteCompany}
            onSaveNote={handleSaveNote}
            onToggleTag={handleToggleTag}
            onAddCustomTag={handleAddCustomTag}
            onSelectJob={(job) => setSelectedJobId(job.id)}
            onClose={() => setSelectedJobId(null)}
          />
          <ScanModal
            open={scanModalOpen}
            onClose={() => setScanModalOpen(false)}
            status={data.status}
            progress={scanProgress}
            scanBadge={scanBadge}
            isStaticHost={isStaticHost}
            onStartScan={handleStartScan}
            onRescore={handleRescore}
            onToggleSchedule={handleToggleSchedule}
          />
          <CommandPalette
            open={commandOpen}
            onClose={() => setCommandOpen(false)}
            jobs={data.jobs}
            employers={data.config.employers}
            presets={workspace.presets}
            theme={theme}
            onTabChange={setActiveTab}
            onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
            onSelectJob={(job) => setSelectedJobId(job.id)}
            onApplyPreset={(preset) => setPendingPreset({ preset, nonce: Date.now() })}
            onOpenShortcuts={() => setShortcutsOpen(true)}
            onOpenScanModal={() => void handleOpenScanOrRefresh()}
            onSearchCompany={(company) => {
              setActiveTab('shortlist');
              setExternalSearch({ query: `company:"${company}"`, nonce: Date.now() });
            }}
          />
          <ShortcutHelpModal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
        </>
      )}

      {/* Undo / Redo Action Toast */}
      {toast && (
        <div
          role="status"
          data-testid="undo-toast"
          className="fixed bottom-4 right-4 z-50 flex items-center gap-2.5 px-3.5 py-2.5 rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-950 shadow-xl border border-slate-700 dark:border-slate-300 text-xs font-medium max-w-sm"
        >
          <span className="truncate">{toast.message}</span>
          {toast.canUndo && (
            <button
              type="button"
              data-testid="toast-undo-btn"
              onClick={handleUndo}
              className="inline-flex items-center gap-1 font-bold text-emerald-400 dark:text-emerald-700 hover:underline shrink-0"
            >
              <Undo2 className="w-3 h-3" />
              Undo
            </button>
          )}
          {toast.canRedo && (
            <button
              type="button"
              data-testid="toast-redo-btn"
              onClick={handleRedo}
              className="inline-flex items-center gap-1 font-bold text-sky-400 dark:text-sky-700 hover:underline shrink-0"
            >
              <Redo2 className="w-3 h-3" />
              Redo
            </button>
          )}
          <button
            type="button"
            onClick={() => setToast(null)}
            aria-label="Dismiss notification"
            className="text-slate-400 hover:text-white dark:hover:text-slate-950 shrink-0"
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      )}
    </div>
  );
}

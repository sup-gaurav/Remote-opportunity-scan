import type { ScoredJobRecord, VerticalDefinition, VerticalId } from '../scanner/types';
import { normCompany, normTitle, resolveDirectApplyUrl } from '../scanner/scoring';

export type TrackingStatus = 'new' | 'saved' | 'applied' | 'skipped';

export interface ShortlistFilterPrefs {
  windowFilter: '24' | '30' | '72' | '168' | 'all';
  verticalFilter: VerticalId | 'all';
  toolFilter: 'all' | 'SAS' | 'SQL' | 'Python' | 'Excel' | 'Power BI' | 'AWS' | 'SAS+SQL';
  tierFilter: string;
  remoteScope: 'all' | 'remote_india' | 'remote_global';
  hideHandled: boolean;
  showExcluded: boolean;
  sortBy: 'score' | 'age' | 'tools' | 'company';
  showTop10: boolean;
}

export const DEFAULT_SHORTLIST_FILTERS: ShortlistFilterPrefs = {
  windowFilter: '30',
  verticalFilter: 'all',
  toolFilter: 'all',
  tierFilter: 'all',
  remoteScope: 'all',
  hideHandled: true,
  showExcluded: false,
  sortBy: 'score',
  showTop10: true,
};

export interface SkippedJobEntry {
  id: string;
  fingerprint: string;
  title: string;
  company: string;
  location: string;
  apply_url: string | null;
  skipped_at: string;
}

export const STORAGE_KEYS = {
  tracking: 'rcra_tracking_v1',
  manualChecks: 'rcra_manual_checks_v1',
  theme: 'rcra_theme_v1',
  filters: 'rcra_shortlist_filters_v1',
  skippedLog: 'rcra_skipped_log_v1',
} as const;

export function safeExternalUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:' || u.protocol === 'http:') {
      return u.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function formatAgeHours(hours: number | null): string {
  if (hours === null || !Number.isFinite(hours)) return 'Unknown';
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m ago`;
  if (hours < 48) return `${Math.round(hours)}h ago`;
  const days = Math.round(hours / 24);
  return `${days}d ago`;
}

export function formatUtcAndIst(iso: string | null | undefined): string {
  if (!iso) return 'Not scheduled';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return 'Not scheduled';
  const ist = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(dt);
  const utc = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'UTC',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(dt);
  return `${ist} IST (${utc} UTC)`;
}

export function formatCountdown(iso: string | null | undefined, nowMs: number = Date.now()): string {
  if (!iso) return 'Paused';
  const target = Date.parse(iso);
  if (Number.isNaN(target)) return 'Paused';
  const diffMs = Math.max(0, target - nowMs);
  const totalMins = Math.floor(diffMs / 60_000);
  const hrs = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hrs === 0) return `in ${mins}m`;
  return `in ${hrs}h ${String(mins).padStart(2, '0')}m`;
}

export function loadTrackingMap(): Record<string, TrackingStatus> {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.tracking);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function saveTrackingMap(map: Record<string, TrackingStatus>): void {
  try {
    localStorage.setItem(STORAGE_KEYS.tracking, JSON.stringify(map));
  } catch {
    // Ignore storage quota errors
  }
}

export function loadManualChecks(): Record<string, string> {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.manualChecks);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function saveManualChecks(map: Record<string, string>): void {
  try {
    localStorage.setItem(STORAGE_KEYS.manualChecks, JSON.stringify(map));
  } catch {
    // Ignore storage quota errors
  }
}

const VALID_WINDOWS = new Set(['24', '30', '72', '168', 'all']);
const VALID_TOOLS = new Set(['all', 'SAS', 'SQL', 'Python', 'Excel', 'Power BI', 'AWS', 'SAS+SQL']);
const VALID_SCOPES = new Set(['all', 'remote_india', 'remote_global']);
const VALID_SORTS = new Set(['score', 'age', 'tools', 'company']);

export function loadShortlistFilters(): ShortlistFilterPrefs {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.filters);
    if (!raw) return { ...DEFAULT_SHORTLIST_FILTERS };
    const parsed = JSON.parse(raw) as Partial<ShortlistFilterPrefs>;
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_SHORTLIST_FILTERS };
    return {
      windowFilter:
        typeof parsed.windowFilter === 'string' && VALID_WINDOWS.has(parsed.windowFilter)
          ? parsed.windowFilter === 'all'
            ? '168'
            : (parsed.windowFilter as ShortlistFilterPrefs['windowFilter'])
          : DEFAULT_SHORTLIST_FILTERS.windowFilter,
      verticalFilter:
        typeof parsed.verticalFilter === 'string' && parsed.verticalFilter
          ? (parsed.verticalFilter as ShortlistFilterPrefs['verticalFilter'])
          : DEFAULT_SHORTLIST_FILTERS.verticalFilter,
      toolFilter:
        typeof parsed.toolFilter === 'string' && VALID_TOOLS.has(parsed.toolFilter)
          ? (parsed.toolFilter as ShortlistFilterPrefs['toolFilter'])
          : DEFAULT_SHORTLIST_FILTERS.toolFilter,
      tierFilter:
        typeof parsed.tierFilter === 'string' && parsed.tierFilter
          ? parsed.tierFilter
          : DEFAULT_SHORTLIST_FILTERS.tierFilter,
      remoteScope:
        typeof parsed.remoteScope === 'string' && VALID_SCOPES.has(parsed.remoteScope)
          ? (parsed.remoteScope as ShortlistFilterPrefs['remoteScope'])
          : DEFAULT_SHORTLIST_FILTERS.remoteScope,
      hideHandled:
        typeof parsed.hideHandled === 'boolean'
          ? parsed.hideHandled
          : DEFAULT_SHORTLIST_FILTERS.hideHandled,
      showExcluded:
        typeof parsed.showExcluded === 'boolean'
          ? parsed.showExcluded
          : DEFAULT_SHORTLIST_FILTERS.showExcluded,
      sortBy:
        typeof parsed.sortBy === 'string' && VALID_SORTS.has(parsed.sortBy)
          ? (parsed.sortBy as ShortlistFilterPrefs['sortBy'])
          : DEFAULT_SHORTLIST_FILTERS.sortBy,
      showTop10:
        typeof parsed.showTop10 === 'boolean'
          ? parsed.showTop10
          : DEFAULT_SHORTLIST_FILTERS.showTop10,
    };
  } catch {
    return { ...DEFAULT_SHORTLIST_FILTERS };
  }
}

export function saveShortlistFilters(prefs: ShortlistFilterPrefs): void {
  try {
    localStorage.setItem(STORAGE_KEYS.filters, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota errors
  }
}

export function jobFingerprint(company: string, title: string): string {
  return `${normCompany(company)}|${normTitle(title)}`;
}

export function loadSkippedLog(): SkippedJobEntry[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.skippedLog);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seenIds = new Set<string>();
    const seenFps = new Set<string>();
    const clean: SkippedJobEntry[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const id = typeof item.id === 'string' ? item.id : '';
      const company = typeof item.company === 'string' ? item.company : '';
      const title = typeof item.title === 'string' ? item.title : '';
      const fingerprint =
        typeof item.fingerprint === 'string' && item.fingerprint
          ? item.fingerprint
          : jobFingerprint(company, title);
      if (!id && !fingerprint) continue;
      if ((id && seenIds.has(id)) || (fingerprint && seenFps.has(fingerprint))) continue;
      if (id) seenIds.add(id);
      if (fingerprint) seenFps.add(fingerprint);
      clean.push({
        id,
        fingerprint,
        title: title || 'Untitled role',
        company: company || 'Unknown employer',
        location: typeof item.location === 'string' ? item.location : '',
        apply_url: typeof item.apply_url === 'string' ? item.apply_url : null,
        skipped_at: typeof item.skipped_at === 'string' ? item.skipped_at : new Date().toISOString(),
      });
    }
    return clean.slice(0, 500);
  } catch {
    return [];
  }
}

export function saveSkippedLog(entries: SkippedJobEntry[]): void {
  try {
    localStorage.setItem(STORAGE_KEYS.skippedLog, JSON.stringify(entries.slice(0, 500)));
  } catch {
    // Ignore storage quota errors
  }
}

function csvCell(value: string | number | null | undefined): string {
  const s = String(value ?? '');
  if (s.includes(',') || s.includes('"') || s.includes('\n')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function exportJobsToCsv(
  jobs: Array<{ job: ScoredJobRecord; liveTotal: number; liveBand: string | null; ageHours: number | null }>,
  verticals: VerticalDefinition[],
  tracking: Record<string, TrackingStatus>
): void {
  const vMap = new Map(verticals.map((v) => [v.id, v.name]));
  const headers = [
    'Score',
    'Band',
    'Title',
    'Company',
    'Primary Vertical',
    'Priority Tools (SAS>SQL>Python>Excel>Power BI>AWS)',
    'Remote Classification',
    'Age (Hours)',
    'Platforms',
    'Tracking Status',
    'Apply URL',
  ];
  const rows = jobs.map(({ job, liveTotal, liveBand, ageHours }) => [
    liveTotal,
    liveBand || job.excluded || 'Excluded',
    job.title,
    job.company,
    vMap.get(job.primary_vertical) || job.primary_vertical,
    job.matched.priority_tools.join(' | '),
    job.remote_label,
    ageHours !== null ? Math.round(ageHours) : '',
    job.platforms.join(' / '),
    tracking[job.id] || 'new',
    resolveDirectApplyUrl(job) || '',
  ]);

  const csv = [headers, ...rows].map((r) => r.map(csvCell).join(',')).join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `remote-credit-risk-analytics-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

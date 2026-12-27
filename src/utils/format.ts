import type { ScoredJobRecord, VerticalDefinition, VerticalId } from '../scanner/types';
import {
  computeRoleKey,
  normCompany,
  normTitle,
  normalizeSourceUrl,
  resolveDirectApplyUrl,
} from '../scanner/scoring';

export type TrackingStatus = 'new' | 'saved' | 'applied' | 'skipped';

export type ShortlistSortKey =
  | 'age'
  | 'best_fresh'
  | 'score'
  | 'tools'
  | 'applicants'
  | 'employer_tier'
  | 'company';

export type SourcePlatformFilter = 'all' | 'linkedin' | 'himalayas' | 'workable' | 'ats' | 'boards';
export type DomainGroupFilter = 'all' | 'credit_risk' | 'data_bi' | 'data_eng';

export interface ShortlistFilterPrefs {
  windowFilter: '24' | '30' | '72' | '168' | '1080' | 'all';
  verticalFilter: VerticalId | 'all';
  domainGroup: DomainGroupFilter;
  sourceFilter: SourcePlatformFilter;
  toolFilter: 'all' | 'SAS' | 'SQL' | 'Python' | 'Excel' | 'Power BI' | 'AWS' | 'SAS+SQL';
  tierFilter: string;
  remoteScope: 'all' | 'remote_india' | 'remote_global';
  hideHandled: boolean;
  hideReposts: boolean;
  onlyNew: boolean;
  showExcluded: boolean;
  sortBy: ShortlistSortKey;
  showTop10: boolean;
}

export const DEFAULT_SHORTLIST_FILTERS: ShortlistFilterPrefs = {
  windowFilter: '168',
  verticalFilter: 'all',
  domainGroup: 'all',
  sourceFilter: 'all',
  toolFilter: 'all',
  tierFilter: 'all',
  remoteScope: 'all',
  hideHandled: true,
  hideReposts: true,
  onlyNew: false,
  showExcluded: false,
  sortBy: 'age',
  showTop10: true,
};

export interface SkippedJobEntry {
  id: string;
  fingerprint: string;
  role_key?: string;
  alt_ids?: string[];
  title: string;
  company: string;
  location: string;
  apply_url: string | null;
  skipped_at: string;
}

export const STORAGE_KEYS = {
  tracking: 'rcra_tracking_v1',
  markFps: 'rcra_mark_fps_v1',
  manualChecks: 'rcra_manual_checks_v1',
  theme: 'rcra_theme_v1',
  filters: 'rcra_shortlist_filters_v2',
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

const VALID_WINDOWS = new Set(['24', '30', '72', '168', '1080', 'all']);
const VALID_TOOLS = new Set(['all', 'SAS', 'SQL', 'Python', 'Excel', 'Power BI', 'AWS', 'SAS+SQL']);
const VALID_SCOPES = new Set(['all', 'remote_india', 'remote_global']);
const VALID_SORTS = new Set(['age', 'best_fresh', 'score', 'tools', 'applicants', 'employer_tier', 'company']);
const VALID_SOURCES = new Set(['all', 'linkedin', 'himalayas', 'workable', 'ats', 'boards']);
const VALID_DOMAINS = new Set(['all', 'credit_risk', 'data_bi', 'data_eng']);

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
      domainGroup:
        typeof parsed.domainGroup === 'string' && VALID_DOMAINS.has(parsed.domainGroup)
          ? (parsed.domainGroup as DomainGroupFilter)
          : DEFAULT_SHORTLIST_FILTERS.domainGroup,
      sourceFilter:
        typeof parsed.sourceFilter === 'string' && VALID_SOURCES.has(parsed.sourceFilter)
          ? (parsed.sourceFilter as SourcePlatformFilter)
          : DEFAULT_SHORTLIST_FILTERS.sourceFilter,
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
      hideReposts:
        typeof parsed.hideReposts === 'boolean'
          ? parsed.hideReposts
          : DEFAULT_SHORTLIST_FILTERS.hideReposts,
      onlyNew:
        typeof parsed.onlyNew === 'boolean'
          ? parsed.onlyNew
          : DEFAULT_SHORTLIST_FILTERS.onlyNew,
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

export function loadMarkFps(): Record<string, TrackingStatus> {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.markFps);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function saveMarkFps(map: Record<string, TrackingStatus>): void {
  try {
    localStorage.setItem(STORAGE_KEYS.markFps, JSON.stringify(map));
  } catch {
    // Ignore storage quota errors
  }
}

function collectNormalizedJobUrls(job: Pick<ScoredJobRecord, 'apply_url' | 'sources'>): string[] {
  const urls = new Set<string>();
  const appUrl = normalizeSourceUrl(job.apply_url);
  if (appUrl) urls.add(appUrl);
  for (const s of job.sources || []) {
    const u = normalizeSourceUrl(s.url);
    if (u) urls.add(u);
  }
  return Array.from(urls);
}

/**
 * Returns normalized URLs that appear on more than one job record so shared/placeholder
 * URLs never cross-contaminate skip/applied fingerprints.
 */
export function computeSharedUrls(
  jobs: Array<Pick<ScoredJobRecord, 'id' | 'apply_url' | 'sources'>>
): Set<string> {
  const counts = new Map<string, number>();
  for (const job of jobs) {
    for (const u of collectNormalizedJobUrls(job)) {
      counts.set(u, (counts.get(u) || 0) + 1);
    }
  }
  const shared = new Set<string>();
  for (const [u, count] of counts.entries()) {
    if (count > 1) shared.add(u);
  }
  return shared;
}

/**
 * Computes all cross-scan persistence fingerprints for a job:
 * id:<id>, id:<alt_id>, role:<role_key>, and url:<normalized_url> (excluding sharedUrls).
 */
export function jobMarkFingerprints(
  job: Pick<ScoredJobRecord, 'id' | 'alt_ids' | 'role_key' | 'company' | 'title' | 'description' | 'excerpt' | 'apply_url' | 'sources'>,
  sharedUrls: Set<string>
): string[] {
  const fps = new Set<string>();
  if (job.id) fps.add(`id:${job.id}`);
  for (const aid of job.alt_ids || []) {
    if (aid) fps.add(`id:${aid}`);
  }
  const rkInfo = computeRoleKey(job);
  const effectiveRoleKey = job.role_key || rkInfo.role_key;
  if (effectiveRoleKey && (job.role_key ? !job.role_key.includes('|generic|id:') : rkInfo.mergeable)) {
    fps.add(`role:${effectiveRoleKey}`);
  }
  for (const u of collectNormalizedJobUrls(job)) {
    if (!sharedUrls.has(u)) {
      fps.add(`url:${u}`);
    }
  }
  return Array.from(fps);
}

const STATUS_PRIORITY: Record<TrackingStatus, number> = {
  new: 0,
  saved: 1,
  skipped: 2,
  applied: 3,
};

/**
 * Synchronizes marks (by job.id) and mark_fps (by id, alt_id, role_key, non-shared normalized url)
 * across scans and data reloads.
 */
export function syncMarksWithJobs(
  marks: Record<string, TrackingStatus>,
  markFps: Record<string, TrackingStatus>,
  jobs: Array<Pick<ScoredJobRecord, 'id' | 'alt_ids' | 'role_key' | 'company' | 'title' | 'description' | 'excerpt' | 'apply_url' | 'sources'>>
): { marks: Record<string, TrackingStatus>; markFps: Record<string, TrackingStatus>; changed: boolean } {
  const sharedUrls = computeSharedUrls(jobs);
  const nextMarks: Record<string, TrackingStatus> = { ...marks };
  const nextFps: Record<string, TrackingStatus> = { ...markFps };
  let changed = false;

  for (const job of jobs) {
    const fps = jobMarkFingerprints(job, sharedUrls);
    let best: TrackingStatus = nextMarks[job.id] || 'new';
    for (const fp of fps) {
      const candidate = nextFps[fp];
      if (candidate && STATUS_PRIORITY[candidate] > STATUS_PRIORITY[best]) {
        best = candidate;
      }
    }
    if (best !== 'new') {
      if (nextMarks[job.id] !== best) {
        nextMarks[job.id] = best;
        changed = true;
      }
      for (const fp of fps) {
        if (nextFps[fp] !== best) {
          nextFps[fp] = best;
          changed = true;
        }
      }
    }
  }

  // Strip any shared URLs that may have been persisted before becoming shared
  for (const su of sharedUrls) {
    const key = `url:${su}`;
    if (key in nextFps) {
      delete nextFps[key];
      changed = true;
    }
  }

  return { marks: nextMarks, markFps: nextFps, changed };
}

/**
 * Applies a status transition for one or more job IDs to both marks and mark_fps.
 * When nextStatus is 'new', removes id, alt_ids, and every fingerprint from both maps.
 */
export function applyMarkChange(
  marks: Record<string, TrackingStatus>,
  markFps: Record<string, TrackingStatus>,
  jobs: Array<Pick<ScoredJobRecord, 'id' | 'alt_ids' | 'role_key' | 'company' | 'title' | 'description' | 'excerpt' | 'apply_url' | 'sources'>>,
  targetJobIds: string[],
  nextStatus: TrackingStatus
): { marks: Record<string, TrackingStatus>; markFps: Record<string, TrackingStatus> } {
  const sharedUrls = computeSharedUrls(jobs);
  const jobById = new Map(jobs.map((j) => [j.id, j]));
  const nextMarks: Record<string, TrackingStatus> = { ...marks };
  const nextFps: Record<string, TrackingStatus> = { ...markFps };
  const touchedFps = new Set<string>();
  const touchedIds = new Set<string>(targetJobIds);

  for (const id of targetJobIds) {
    const job = jobById.get(id);
    if (!job) continue;
    for (const aid of job.alt_ids || []) touchedIds.add(aid);
    for (const fp of jobMarkFingerprints(job, sharedUrls)) touchedFps.add(fp);
  }

  if (nextStatus === 'new') {
    for (const id of touchedIds) delete nextMarks[id];
    for (const fp of touchedFps) delete nextFps[fp];
    // Also remove matching id entries on any other job sharing a non-shared fingerprint
    for (const job of jobs) {
      const fps = jobMarkFingerprints(job, sharedUrls);
      if (fps.some((fp) => touchedFps.has(fp))) {
        delete nextMarks[job.id];
        for (const aid of job.alt_ids || []) delete nextMarks[aid];
      }
    }
  } else {
    for (const id of targetJobIds) nextMarks[id] = nextStatus;
    for (const fp of touchedFps) nextFps[fp] = nextStatus;
    for (const job of jobs) {
      const fps = jobMarkFingerprints(job, sharedUrls);
      if (fps.some((fp) => touchedFps.has(fp))) {
        nextMarks[job.id] = nextStatus;
      }
    }
  }

  return { marks: nextMarks, markFps: nextFps };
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
        role_key: typeof item.role_key === 'string' ? item.role_key : undefined,
        alt_ids: Array.isArray(item.alt_ids) ? item.alt_ids.filter((x): x is string => typeof x === 'string') : undefined,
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

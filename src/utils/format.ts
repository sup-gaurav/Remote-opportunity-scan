import type { ScoredJobRecord, VerticalDefinition } from '../scanner/types';
import { resolveDirectApplyUrl } from '../scanner/scoring';

export type TrackingStatus = 'new' | 'saved' | 'applied' | 'skipped';

export const STORAGE_KEYS = {
  tracking: 'rcra_tracking_v1',
  manualChecks: 'rcra_manual_checks_v1',
  theme: 'rcra_theme_v1',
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
    'Priority Tools (SAS>SQL>Python>Excel)',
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

import { useEffect, useState } from 'react';
import { Command, Moon, Radar, RefreshCw, Sun } from 'lucide-react';
import { formatAgeHours, formatUtcAndIst, safeExternalUrl } from '../utils/format';

export type NavTab = 'shortlist' | 'employers' | 'launcher' | 'coverage' | 'logic';

export interface ScanBadgeInfo {
  running: boolean;
  startedAt: string | null;
  lastFinishedAt: string | null;
  lastStatus: 'success' | 'partial' | 'failure' | 'unknown';
  viewUrl: string | null;
}

interface TopBarProps {
  activeTab: NavTab;
  onTabChange: (tab: NavTab) => void;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  onOpenScanModal: () => void;
  onOpenCommandPalette?: () => void;
  isScanning: boolean;
  isRefreshing?: boolean;
  scanBadge: ScanBadgeInfo | null;
  qualifiedCount: number;
}

function formatElapsedShort(startedIso: string | null, nowMs: number): string {
  if (!startedIso) return 'now';
  const startMs = Date.parse(startedIso);
  if (Number.isNaN(startMs)) return 'now';
  const totalMins = Math.max(0, Math.floor((nowMs - startMs) / 60_000));
  if (totalMins < 1) return '<1m';
  if (totalMins < 60) return `${totalMins}m`;
  const hrs = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  return mins === 0 ? `${hrs}h` : `${hrs}h ${mins}m`;
}

function statusMeta(status: ScanBadgeInfo['lastStatus']): { label: string; dotClass: string } {
  switch (status) {
    case 'success':
      return { label: 'Success', dotClass: 'bg-emerald-600 dark:bg-emerald-400' };
    case 'partial':
      return { label: 'Partial', dotClass: 'bg-amber-500 dark:bg-amber-400' };
    case 'failure':
      return { label: 'Failed', dotClass: 'bg-rose-600 dark:bg-rose-400' };
    default:
      return { label: 'Complete', dotClass: 'bg-slate-400 dark:bg-slate-500' };
  }
}

const NAV_ITEMS: { id: NavTab; label: string }[] = [
  { id: 'shortlist', label: 'Shortlist' },
  { id: 'employers', label: 'Employers' },
  { id: 'launcher', label: 'Launcher' },
  { id: 'coverage', label: 'Coverage' },
  { id: 'logic', label: 'Logic & schedule' },
];

export function TopBar({
  activeTab,
  onTabChange,
  theme,
  onToggleTheme,
  onOpenScanModal,
  onOpenCommandPalette,
  isScanning,
  isRefreshing = false,
  scanBadge,
  qualifiedCount,
}: TopBarProps) {
  const spinning = isScanning || isRefreshing;
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);

  const viewHref = safeExternalUrl(scanBadge?.viewUrl);
  const lastAgeHours = scanBadge?.lastFinishedAt
    ? (() => {
        const ms = Date.parse(scanBadge.lastFinishedAt);
        return Number.isNaN(ms) ? null : Math.max(0, (nowMs - ms) / 3_600_000);
      })()
    : null;
  const lastMeta = statusMeta(scanBadge?.lastStatus ?? 'unknown');

  const renderStatusPill = () => {
    if (isScanning) {
      return (
        <span
          className="inline-flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300 font-mono tabular whitespace-nowrap"
          title={scanBadge?.startedAt ? `Started ${formatUtcAndIst(scanBadge.startedAt)}` : 'Scan in progress'}
        >
          <span className="w-2 h-2 rounded-full bg-slate-500 dark:bg-slate-400 animate-pulse shrink-0" />
          <span>Scan running · {formatElapsedShort(scanBadge?.startedAt ?? null, nowMs)}</span>
          <span>·</span>
          {viewHref ? (
            <a
              href={viewHref}
              target="_blank"
              rel="noopener noreferrer"
              className="underline underline-offset-2 hover:text-slate-950 dark:hover:text-white font-sans font-medium"
            >
              view
            </a>
          ) : (
            <button
              type="button"
              onClick={onOpenScanModal}
              className="underline underline-offset-2 hover:text-slate-950 dark:hover:text-white font-sans font-medium"
            >
              view
            </button>
          )}
        </span>
      );
    }

    if (!scanBadge?.lastFinishedAt) return null;

    return (
      <span
        className="inline-flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300 whitespace-nowrap"
        title={`Last scan finished: ${formatUtcAndIst(scanBadge.lastFinishedAt)}`}
      >
        <span className={`w-2 h-2 rounded-full shrink-0 ${lastMeta.dotClass}`} />
        <span className="font-mono tabular">
          Last scan · {formatAgeHours(lastAgeHours)}
        </span>
        <span>·</span>
        <span
          className={
            scanBadge.lastStatus === 'failure'
              ? 'font-semibold text-rose-600 dark:text-rose-400'
              : scanBadge.lastStatus === 'partial'
                ? 'font-semibold text-amber-600 dark:text-amber-400'
                : 'font-semibold text-emerald-700 dark:text-emerald-400'
          }
        >
          {lastMeta.label}
        </span>
        <span>·</span>
        {viewHref ? (
          <a
            href={viewHref}
            target="_blank"
            rel="noopener noreferrer"
            className="underline underline-offset-2 hover:text-slate-950 dark:hover:text-white font-medium"
          >
            view
          </a>
        ) : (
          <button
            type="button"
            onClick={onOpenScanModal}
            className="underline underline-offset-2 hover:text-slate-950 dark:hover:text-white font-medium"
          >
            view
          </button>
        )}
      </span>
    );
  };

  return (
    <header className="sticky top-0 z-30 border-b border-slate-200 dark:border-slate-800 bg-white/95 dark:bg-slate-950/95 backdrop-blur-sm">
      <div className="max-w-[1400px] mx-auto px-4 sm:px-6 h-14 flex items-center justify-between gap-4">
        {/* Zone 1: Brand wordmark */}
        <button
          type="button"
          onClick={() => onTabChange('shortlist')}
          className="flex items-center gap-2.5 text-left shrink-0 group focus:outline-none"
        >
          <div className="w-8 h-8 rounded-md bg-emerald-700 dark:bg-emerald-600 text-white flex items-center justify-center shrink-0">
            <Radar className="w-4 h-4" />
          </div>
          <div className="leading-tight">
            <div className="text-sm font-bold tracking-tight text-slate-900 dark:text-slate-50 whitespace-nowrap">
              CreditRisk<span className="text-emerald-700 dark:text-emerald-400">Radar</span>
            </div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400 hidden 2xl:block whitespace-nowrap">
              Remote Analytics · SAS / SQL / Py / Excel / Power BI / AWS
            </div>
          </div>
        </button>

        {/* Zone 2: Clean flat navigation links */}
        <nav aria-label="Primary navigation" className="hidden md:flex items-center gap-0.5 h-full">
          {NAV_ITEMS.map((item) => {
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onTabChange(item.id)}
                className={`relative h-full px-2.5 text-sm font-medium transition-colors whitespace-nowrap shrink-0 flex items-center gap-1.5 ${
                  active
                    ? 'text-slate-950 dark:text-white'
                    : 'text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                }`}
              >
                <span>{item.label}</span>
                {item.id === 'shortlist' && (
                  <span className="font-mono tabular text-[11px] text-emerald-700 dark:text-emerald-400 font-semibold">
                    {qualifiedCount}
                  </span>
                )}
                {active && (
                  <span className="absolute bottom-0 left-3 right-3 h-0.5 bg-emerald-700 dark:bg-emerald-400" />
                )}
              </button>
            );
          })}
        </nav>

        {/* Zone 3: Live scan status + Command Palette + Theme toggle + Refresh / Scanning CTA */}
        <div className="flex items-center gap-2 sm:gap-2.5 shrink-0">
          <div className="hidden lg:flex items-center">{renderStatusPill()}</div>
          {onOpenCommandPalette && (
            <button
              type="button"
              data-testid="cmd-palette-trigger"
              onClick={onOpenCommandPalette}
              aria-label="Open command palette"
              title="Command Palette (Ctrl/⌘ + K)"
              className="h-8 px-2 rounded-md border border-slate-200 dark:border-slate-800 flex items-center gap-1.5 text-[11px] font-mono text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-900 hover:text-slate-900 dark:hover:text-slate-100 transition-colors shrink-0"
            >
              <Command className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">K</span>
            </button>
          )}
          <button
            type="button"
            onClick={onToggleTheme}
            aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
            className="w-8 h-8 rounded-md border border-slate-200 dark:border-slate-800 flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-900 transition-colors shrink-0"
          >
            {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </button>
          <button
            type="button"
            onClick={onOpenScanModal}
            aria-label={spinning ? 'Scanning in progress' : 'Refresh scan'}
            className="h-9 px-4 rounded-lg bg-emerald-800 hover:bg-emerald-900 dark:bg-emerald-600 dark:hover:bg-emerald-500 text-white text-xs font-semibold flex items-center gap-2 transition-colors whitespace-nowrap shrink-0 shadow-sm"
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${spinning ? 'animate-spin' : ''}`}
              style={spinning ? { animation: 'spin 1s linear infinite' } : undefined}
            />
            <span>{spinning ? 'Scanning' : 'Refresh'}</span>
          </button>
        </div>
      </div>

      {/* Compact mobile live status row */}
      {(isScanning || scanBadge?.lastFinishedAt) && (
        <div className="sm:hidden border-t border-slate-100 dark:border-slate-800/80 px-4 py-1.5 flex items-center justify-center">
          {renderStatusPill()}
        </div>
      )}

      {/* Mobile tab strip */}
      <div className="md:hidden border-t border-slate-200 dark:border-slate-800 overflow-x-auto">
        <div className="flex items-center px-3 gap-1">
          {NAV_ITEMS.map((item) => {
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onTabChange(item.id)}
                className={`relative py-2.5 px-3 text-xs font-semibold whitespace-nowrap shrink-0 ${
                  active
                    ? 'text-emerald-700 dark:text-emerald-400'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                {item.label}
                {active && (
                  <span className="absolute bottom-0 left-2 right-2 h-0.5 bg-emerald-700 dark:bg-emerald-400" />
                )}
              </button>
            );
          })}
        </div>
      </div>
    </header>
  );
}

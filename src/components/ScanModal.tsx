import { useEffect, useRef } from 'react';
import { Clock, ExternalLink, Play, RefreshCw, SlidersHorizontal, X } from 'lucide-react';
import type { LiveScanProgress } from '../server/liveScanner';
import type { ScanStatus } from '../scanner/types';
import type { ScanBadgeInfo } from './TopBar';
import { formatCountdown, formatUtcAndIst, safeExternalUrl } from '../utils/format';

interface ScanModalProps {
  open: boolean;
  onClose: () => void;
  status: ScanStatus;
  progress: LiveScanProgress;
  scanBadge?: ScanBadgeInfo | null;
  isStaticHost: boolean;
  onStartScan: (mode: 'quick' | 'ats' | 'full') => Promise<void>;
  onRescore: () => Promise<void>;
  onToggleSchedule: (enabled: boolean) => Promise<void>;
}

function detectGitHubRepo(): { owner: string; repo: string } | null {
  try {
    const host = window.location.hostname.toLowerCase();
    if (!host.endsWith('.github.io')) return null;
    const owner = host.replace(/\.github\.io$/, '');
    const seg = window.location.pathname.split('/').filter(Boolean)[0];
    if (!owner || !seg) return null;
    return { owner, repo: seg };
  } catch {
    return null;
  }
}

export function ScanModal({
  open,
  onClose,
  status,
  progress,
  scanBadge,
  isStaticHost,
  onStartScan,
  onRescore,
  onToggleSchedule,
}: ScanModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open) {
      if (!el.open) el.showModal();
    } else if (el.open) {
      el.close();
    }
  }, [open]);

  if (!open) {
    return <dialog ref={dialogRef} className="hidden" />;
  }

  const pct = progress.total_steps > 0 ? Math.round((progress.completed_steps / progress.total_steps) * 100) : 0;
  const gh = detectGitHubRepo();
  const actionsUrl = gh
    ? `https://github.com/${gh.owner}/${gh.repo}/actions/workflows/scan.yml`
    : 'https://github.com/';
  const issueScanUrl = gh
    ? `https://github.com/${gh.owner}/${gh.repo}/issues/new?title=${encodeURIComponent('[SCAN] Run remote credit risk analytics scan')}&body=${encodeURIComponent('Triggered from the GitHub Pages dashboard.')}`
    : null;

  return (
    <dialog
      ref={dialogRef}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
      className="m-auto w-full max-w-lg rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-2xl p-0 overflow-hidden"
    >
      <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
        <div>
          <h2 className="text-sm font-bold text-slate-950 dark:text-white">
            Remote Credit Risk Analytics Scanner
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            6-phase remote pipeline · LinkedIn f_WT=2 + Public ATS Feeds
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close scan dialog"
          className="p-1.5 rounded-md text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="p-5 space-y-4">
        {/* Live GitHub Actions Running Banner */}
        {!progress.running && scanBadge?.running && (
          <div className="p-3.5 rounded-md border border-emerald-200 dark:border-emerald-900 bg-emerald-50/60 dark:bg-emerald-950/30 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-xs font-semibold text-emerald-800 dark:text-emerald-300">
              <RefreshCw className="w-3.5 h-3.5 animate-spin shrink-0" />
              <div>
                <div>6-batch GitHub Actions scan is running</div>
                {scanBadge.startedAt && (
                  <div className="text-[11px] font-normal font-mono text-emerald-700 dark:text-emerald-400">
                    Started {formatUtcAndIst(scanBadge.startedAt)}
                  </div>
                )}
              </div>
            </div>
            {safeExternalUrl(scanBadge.viewUrl) && (
              <a
                href={safeExternalUrl(scanBadge.viewUrl)!}
                target="_blank"
                rel="noopener noreferrer"
                className="text-xs font-semibold text-emerald-800 dark:text-emerald-300 underline underline-offset-2 shrink-0 inline-flex items-center gap-1"
              >
                <span>View live</span>
                <ExternalLink className="w-3 h-3" />
              </a>
            )}
          </div>
        )}

        {/* Live Progress */}
        {progress.running && (
          <div className="p-3.5 rounded-md border border-emerald-200 dark:border-emerald-900 bg-emerald-50/60 dark:bg-emerald-950/30">
            <div className="flex items-center justify-between text-xs font-semibold text-emerald-800 dark:text-emerald-300">
              <span>{progress.current_phase}</span>
              <span className="font-mono tabular">{pct}%</span>
            </div>
            <div className="mt-2 h-1.5 w-full rounded-full bg-emerald-100 dark:bg-emerald-950 overflow-hidden">
              <div
                className="h-full bg-emerald-600 dark:bg-emerald-400 transition-all duration-300"
                style={{ width: `${Math.max(8, pct)}%` }}
              />
            </div>
            <div className="mt-1.5 text-[11px] text-emerald-700 dark:text-emerald-400 font-mono tabular">
              Live remote observations captured: {progress.live_observations}
            </div>
          </div>
        )}

        {isStaticHost ? (
          <div className="space-y-3">
            <div className="p-3.5 rounded-md border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-xs space-y-1.5">
              <div className="font-bold text-slate-900 dark:text-white">
                Hosted on GitHub Pages (Automated 4h GitHub Actions)
              </div>
              <p className="text-slate-600 dark:text-slate-300 leading-relaxed">
                GitHub Actions runs the 6-phase remote scanner automatically every 4 hours at odd off-peak times (:17 UTC / :47 IST, backed by an hourly watchdog) and republishes this dashboard. Trigger an on-demand scan directly on GitHub:
              </p>
            </div>
            <a
              href={actionsUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="w-full p-3 rounded-md border border-emerald-600 bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold flex items-center justify-between"
            >
              <span>Open GitHub Actions → Run Workflow</span>
              <ExternalLink className="w-4 h-4 shrink-0" />
            </a>
            {issueScanUrl && (
              <a
                href={issueScanUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="w-full p-3 rounded-md border border-slate-200 dark:border-slate-700 hover:border-emerald-600 text-xs font-semibold flex items-center justify-between text-slate-800 dark:text-slate-100"
              >
                <span>Open [SCAN] Issue Request (Repo Owner One-Click)</span>
                <ExternalLink className="w-4 h-4 shrink-0 text-emerald-700 dark:text-emerald-400" />
              </a>
            )}
          </div>
        ) : (
          <div className="space-y-2">
            <button
              type="button"
              disabled={progress.running}
              onClick={() => void onStartScan('quick')}
              className="w-full text-left p-3 rounded-md border border-slate-200 dark:border-slate-800 hover:border-emerald-500 dark:hover:border-emerald-600 disabled:opacity-50 transition-colors flex items-center justify-between gap-3"
            >
              <div>
                <div className="text-xs font-bold text-slate-900 dark:text-white">
                  Quick Remote Live Scan (Recommended)
                </div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                  Queries top remote vertical feeds (LinkedIn f_WT=2 + Greenhouse, Lever, SmartRecruiters, Ashby) and merges new remote roles.
                </div>
              </div>
              <Play className="w-4 h-4 text-emerald-700 dark:text-emerald-400 shrink-0" />
            </button>

            <button
              type="button"
              disabled={progress.running}
              onClick={() => void onStartScan('ats')}
              className="w-full text-left p-3 rounded-md border border-slate-200 dark:border-slate-800 hover:border-emerald-500 dark:hover:border-emerald-600 disabled:opacity-50 transition-colors flex items-center justify-between gap-3"
            >
              <div>
                <div className="text-xs font-bold text-slate-900 dark:text-white">
                  Public ATS Remote Feeds Only
                </div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                  Skips LinkedIn guest endpoints; pulls fresh remote listings directly from verified career-portal JSON feeds.
                </div>
              </div>
              <RefreshCw className="w-4 h-4 text-slate-500 shrink-0" />
            </button>

            <button
              type="button"
              disabled={progress.running}
              onClick={() => void onRescore()}
              className="w-full text-left p-3 rounded-md border border-slate-200 dark:border-slate-800 hover:border-emerald-500 dark:hover:border-emerald-600 disabled:opacity-50 transition-colors flex items-center justify-between gap-3"
            >
              <div>
                <div className="text-xs font-bold text-slate-900 dark:text-white">
                  Rescore Archive (Zero Network Calls)
                </div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                  Re-applies SAS &gt; SQL &gt; Python &gt; Excel priority weights, remote gating, and freshness decay immediately.
                </div>
              </div>
              <SlidersHorizontal className="w-4 h-4 text-slate-500 shrink-0" />
            </button>
          </div>
        )}

        {/* 4-Hour Schedule Control */}
        <div className="pt-3 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <Clock className="w-4 h-4 text-emerald-700 dark:text-emerald-400 mt-0.5 shrink-0" />
            <div>
              <div className="text-xs font-semibold text-slate-900 dark:text-white">
                Automatic 4-Hour Odd-Time Schedule
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular">
                {status.auto_schedule_enabled
                  ? `Next run ${formatCountdown(status.next_auto_run)} · ${formatUtcAndIst(status.next_auto_run)}`
                  : 'Automatic 4h runs paused'}
              </div>
            </div>
          </div>
          {!isStaticHost && (
            <button
              type="button"
              onClick={() => void onToggleSchedule(!status.auto_schedule_enabled)}
              className={`h-7 px-3 rounded-md text-xs font-semibold border transition-colors shrink-0 ${
                status.auto_schedule_enabled
                  ? 'border-emerald-600 text-emerald-700 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-950/40'
                  : 'border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300'
              }`}
            >
              {status.auto_schedule_enabled ? '4h Auto: ON' : '4h Auto: OFF'}
            </button>
          )}
        </div>
      </div>
    </dialog>
  );
}

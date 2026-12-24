import { useEffect, useRef } from 'react';
import { ExternalLink, Globe, X } from 'lucide-react';
import type { PriorityToolKey, ScoredJobRecord, ScoringConfig, VerticalDefinition } from '../scanner/types';
import { isDirectJobUrl, resolveDirectApplyUrl } from '../scanner/scoring';
import { formatAgeHours, formatUtcAndIst, safeExternalUrl, type TrackingStatus } from '../utils/format';

interface RoleDrawerProps {
  job: ScoredJobRecord | null;
  liveTotal: number;
  liveFresh: number;
  liveBand: string | null;
  liveExcluded: string | null;
  ageHours: number | null;
  scoringConfig: ScoringConfig;
  verticals: VerticalDefinition[];
  trackingStatus: TrackingStatus;
  onTrackingChange: (jobId: string, status: TrackingStatus) => void;
  onClose: () => void;
}

const TOOL_ORDER: PriorityToolKey[] = ['SAS', 'SQL', 'Python', 'Excel', 'Power BI', 'AWS'];

export function RoleDrawer({
  job,
  liveTotal,
  liveFresh,
  liveBand,
  liveExcluded,
  ageHours,
  scoringConfig,
  verticals,
  trackingStatus,
  onTrackingChange,
  onClose,
}: RoleDrawerProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (job) {
      if (!el.open) el.showModal();
    } else if (el.open) {
      el.close();
    }
  }, [job]);

  if (!job) {
    return <dialog ref={dialogRef} className="hidden" />;
  }

  const vMap = new Map(verticals.map((v) => [v.id, v]));
  const primaryVert = vMap.get(job.primary_vertical);
  const applyHref = safeExternalUrl(resolveDirectApplyUrl(job));
  const isLinkedinApply = Boolean(applyHref && /(?:^|\.)linkedin\.com\/(?:comm\/)?jobs\/view\/\d+/i.test(applyHref));
  const s = job.score;
  const w = scoringConfig.weights;

  const breakdownRows = s
    ? [
        { label: 'Credit Risk Analytics Role Fit', value: s.role, max: w.role, detail: s.role_class },
        {
          label: 'JD Tool Priority (SAS > SQL > Py > XL > PBI > AWS)',
          value: s.tools,
          max: w.tools,
          detail: job.matched.priority_tools.length > 0 ? job.matched.priority_tools.join(' · ') : 'No priority tool hit',
        },
        {
          label: 'Credit Domain & Quant Techniques',
          value: s.domain,
          max: w.domain,
          detail: `${job.matched.core.length} domain · ${job.matched.techniques.length} techniques`,
        },
        {
          label: 'Employer Tier',
          value: s.employer,
          max: w.employer,
          detail: job.tier ? `Tier ${job.tier}` : 'Non-target / Financial',
        },
        { label: 'Seniority Band', value: s.seniority, max: w.seniority, detail: s.seniority_label },
        { label: 'Remote Eligibility', value: s.remote, max: w.remote, detail: job.remote_label },
        { label: 'Freshness & Applicants', value: liveFresh, max: w.freshness, detail: formatAgeHours(ageHours) },
      ]
    : [];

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
      className="fixed inset-y-0 right-0 left-auto m-0 h-full max-h-full w-full max-w-xl bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border-l border-slate-200 dark:border-slate-800 shadow-2xl p-0 overflow-hidden"
    >
      <div className="h-full flex flex-col">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
              <span className="font-semibold text-slate-800 dark:text-slate-200">{job.company}</span>
              <span>·</span>
              <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400 font-medium">
                <Globe className="w-3 h-3" />
                {job.remote_label}
              </span>
              {job.tier && (
                <>
                  <span>·</span>
                  <span className="font-mono tabular">Tier {job.tier}</span>
                </>
              )}
            </div>
            <h2 className="mt-1 text-base font-bold text-slate-950 dark:text-white leading-snug">
              {job.title}
            </h2>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
              <span className="font-medium text-slate-700 dark:text-slate-300">
                {primaryVert?.name || job.primary_vertical}
              </span>
              {job.verticals.length > 1 && (
                <span>
                  + {job.verticals.slice(1).map((id) => vMap.get(id)?.shortName || id).join(', ')}
                </span>
              )}
              <span>·</span>
              <span className="font-mono tabular">{formatAgeHours(ageHours)}</span>
              {job.reposted && (
                <span
                  title={
                    job.original_posted_at
                      ? `Originally posted: ${formatUtcAndIst(job.original_posted_at)}`
                      : 'Detected repost'
                  }
                  className="px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 text-[10px] font-bold uppercase tracking-wide"
                >
                  Repost
                </span>
              )}
              {job.applicants_text && (
                <>
                  <span>·</span>
                  <span>{job.applicants_text}</span>
                </>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close role details"
            className="p-1.5 rounded-md text-slate-500 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable body */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-5">
          {/* Score & Tracking Action Bar */}
          <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-slate-200 dark:border-slate-800">
            <div className="flex items-baseline gap-3">
              <div className="font-mono tabular text-3xl font-bold text-slate-950 dark:text-white">
                {liveTotal}
                <span className="text-sm font-normal text-slate-400">/100</span>
              </div>
              <div className="text-xs">
                {liveExcluded ? (
                  <span className="font-semibold text-rose-600 dark:text-rose-400">
                    Excluded: {liveExcluded.replace(/_/g, ' ')}
                  </span>
                ) : (
                  <span
                    className={`font-semibold ${
                      liveBand === 'Tier 1'
                        ? 'text-emerald-700 dark:text-emerald-400'
                        : liveBand === 'Tier 2'
                          ? 'text-sky-700 dark:text-sky-400'
                          : 'text-amber-700 dark:text-amber-400'
                    }`}
                  >
                    {liveBand || 'Qualified'}
                  </span>
                )}
                {s && s.cap < 100 && (
                  <div className="text-slate-500 dark:text-slate-400 font-mono tabular">Cap {s.cap}</div>
                )}
              </div>
            </div>

            <div className="flex items-center gap-2">
              <label htmlFor="drawer-track-select" className="sr-only">
                Tracking status
              </label>
              <select
                id="drawer-track-select"
                value={trackingStatus}
                onChange={(e) => onTrackingChange(job.id, e.target.value as TrackingStatus)}
                className="h-8 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs font-medium text-slate-800 dark:text-slate-100"
              >
                <option value="new">Status: New</option>
                <option value="saved">Status: Saved</option>
                <option value="applied">Status: Applied</option>
                <option value="skipped">Status: Skipped</option>
              </select>
              {applyHref && (
                <a
                  href={applyHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="h-8 px-3 rounded-md bg-emerald-700 hover:bg-emerald-800 dark:bg-emerald-600 dark:hover:bg-emerald-500 text-white text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap"
                >
                  <span>{isLinkedinApply ? 'Apply on LinkedIn' : 'Apply Directly'}</span>
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
              )}
            </div>
          </div>

          {/* JD Tool Priority Matrix */}
          <section>
            <div className="flex items-center justify-between mb-2">
              <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                JD Tool Priority Stack (SAS &gt; SQL &gt; Python &gt; Excel &gt; Power BI &gt; AWS)
              </h3>
              <span className="font-mono tabular text-xs text-slate-500 dark:text-slate-400">
                {s?.tools ?? 0}/{w.tools} pts
              </span>
            </div>
            <div className="grid grid-cols-3 sm:grid-cols-6 gap-2">
              {TOOL_ORDER.map((tool, index) => {
                const cfgTool = scoringConfig.tool_priority.find((t) => t.key === tool);
                const maxPts = cfgTool?.points ?? 0;
                const earned = s?.tool_points[tool] ?? 0;
                const hit = earned > 0;
                return (
                  <div
                    key={tool}
                    className={`p-2.5 rounded-md border ${
                      hit
                        ? 'border-emerald-300 dark:border-emerald-800 bg-emerald-50/50 dark:bg-emerald-950/30'
                        : 'border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-950/40 opacity-60'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-[10px] font-mono text-slate-500 dark:text-slate-400">P{index + 1}</span>
                      <span
                        className={`font-mono tabular text-xs font-semibold ${
                          hit ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-400'
                        }`}
                      >
                        {hit ? `+${earned}` : `0/${maxPts}`}
                      </span>
                    </div>
                    <div className="mt-1 text-sm font-bold text-slate-900 dark:text-white">{tool}</div>
                  </div>
                );
              })}
            </div>
            {job.matched.secondary_tools.length > 0 && (
              <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
                Secondary tools in JD:{' '}
                <span className="text-slate-700 dark:text-slate-300 font-medium">
                  {job.matched.secondary_tools.join(' · ')}
                </span>
              </p>
            )}
          </section>

          {/* Score Breakdown Bars */}
          {breakdownRows.length > 0 && (
            <section>
              <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2.5">
                Score Breakdown
              </h3>
              <div className="space-y-2.5">
                {breakdownRows.map((row) => {
                  const pct = row.max > 0 ? Math.min(100, Math.round((row.value / row.max) * 100)) : 0;
                  return (
                    <div key={row.label}>
                      <div className="flex items-center justify-between text-xs mb-1">
                        <span className="font-medium text-slate-700 dark:text-slate-200">{row.label}</span>
                        <span className="font-mono tabular text-slate-600 dark:text-slate-300">
                          {row.value}/{row.max}
                        </span>
                      </div>
                      <div className="h-1.5 w-full rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                        <div
                          className="h-full bg-emerald-600 dark:bg-emerald-500 rounded-full"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">{row.detail}</div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* Domain & Techniques Matched */}
          {(job.matched.core.length > 0 || job.matched.techniques.length > 0) && (
            <section className="pt-3 border-t border-slate-200 dark:border-slate-800">
              <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
                Credit Risk Analytics Signals
              </h3>
              {job.matched.core.length > 0 && (
                <p className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed">
                  <span className="text-slate-500 dark:text-slate-400">Domain: </span>
                  {job.matched.core.join(' · ')}
                </p>
              )}
              {job.matched.techniques.length > 0 && (
                <p className="mt-1 text-xs text-slate-700 dark:text-slate-300 leading-relaxed">
                  <span className="text-slate-500 dark:text-slate-400">Methods: </span>
                  {job.matched.techniques.join(' · ')}
                </p>
              )}
            </section>
          )}

          {/* JD Excerpt */}
          <section className="pt-3 border-t border-slate-200 dark:border-slate-800">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
              Job Description Excerpt
            </h3>
            <p className="text-xs leading-relaxed text-slate-700 dark:text-slate-300 whitespace-pre-line">
              {job.excerpt || job.description || 'No description body captured yet.'}
            </p>
          </section>

          {/* Freshness & Provenance */}
          <section className="pt-3 border-t border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400 space-y-1">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
              Freshness & Source Provenance
            </h3>
            <div>
              Posted estimate:{' '}
              <span className="font-mono tabular text-slate-700 dark:text-slate-300">
                {formatUtcAndIst(job.posted_at)}
              </span>{' '}
              ({job.precision || 'day'} precision)
            </div>
            {job.original_posted_at && job.original_posted_at !== job.posted_at && (
              <div>
                Originally posted:{' '}
                <span className="font-mono tabular text-amber-700 dark:text-amber-400">
                  {formatUtcAndIst(job.original_posted_at)}
                </span>
              </div>
            )}
            {(job.cities?.length ?? 0) > 1 && (
              <div>
                Merged cities ({job.cities.length}):{' '}
                <span className="text-slate-700 dark:text-slate-300 font-medium">
                  {job.cities.join(' · ')}
                </span>
              </div>
            )}
            {(job.alt_ids?.length ?? 0) > 0 && (
              <div>
                Merged duplicate IDs:{' '}
                <span className="font-mono tabular text-slate-700 dark:text-slate-300">
                  {job.alt_ids.length}
                </span>
              </div>
            )}
            <div>
              Platforms:{' '}
              <span className="text-slate-700 dark:text-slate-300 font-medium">{job.platforms.join(' · ')}</span>
            </div>
            <div className="pt-1 flex flex-wrap gap-3">
              {job.sources
                .filter((src) => isDirectJobUrl(src.url))
                .map((src, idx) => {
                  const href = safeExternalUrl(src.url);
                  if (!href) return null;
                  return (
                    <a
                      key={`${src.platform}-${idx}`}
                      href={href}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400 hover:underline font-medium"
                    >
                      <span>Open on {src.platform}</span>
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  );
                })}
            </div>
          </section>
        </div>
      </div>
    </dialog>
  );
}

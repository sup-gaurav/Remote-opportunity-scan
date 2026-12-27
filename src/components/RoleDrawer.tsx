import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Ban,
  ExternalLink,
  FileText,
  Globe,
  Pin,
  PinOff,
  Plus,
  StickyNote,
  Tag,
  X,
} from 'lucide-react';
import type { PriorityToolKey, ScoredJobRecord, ScoringConfig, VerticalDefinition } from '../scanner/types';
import { isDirectJobUrl, resolveDirectApplyUrl } from '../scanner/scoring';
import { formatAgeHours, formatUtcAndIst, safeExternalUrl, type TrackingStatus } from '../utils/format';
import { extractJdSignals, findSimilarRoles } from '../utils/jdSignals';
import {
  STARTER_TAGS,
  stableRoleKey,
  type RoleNote,
} from '../utils/workspaceStore';
import { HighlightText } from './HighlightText';

interface RoleDrawerProps {
  job: ScoredJobRecord | null;
  allJobs?: ScoredJobRecord[];
  liveTotal: number;
  liveFresh: number;
  liveBand: string | null;
  liveExcluded: string | null;
  ageHours: number | null;
  scoringConfig: ScoringConfig;
  verticals: VerticalDefinition[];
  trackingStatus: TrackingStatus;
  searchTerms?: string[];
  pinned?: boolean;
  note?: RoleNote | null;
  tags?: string[];
  tagCatalog?: string[];
  onTrackingChange: (jobId: string, status: TrackingStatus) => void;
  onTogglePin?: (job: ScoredJobRecord) => void;
  onMuteCompany?: (company: string) => void;
  onSaveNote?: (roleKey: string, text: string) => void;
  onToggleTag?: (roleKey: string, tag: string) => void;
  onAddCustomTag?: (roleKey: string, tag: string) => void;
  onSelectJob?: (job: ScoredJobRecord) => void;
  onClose: () => void;
  /** Slot for CRM / Outreach / Readiness extensions in later batches */
  renderSignalsExtra?: (job: ScoredJobRecord) => React.ReactNode;
  renderCrmExtra?: (job: ScoredJobRecord, roleKey: string) => React.ReactNode;
  renderHeaderExtra?: (job: ScoredJobRecord) => React.ReactNode;
}

const TOOL_ORDER: PriorityToolKey[] = ['SAS', 'SQL', 'Python', 'Excel', 'Power BI', 'AWS'];

type DrawerTab = 'overview' | 'jd' | 'notes';

export function RoleDrawer({
  job,
  allJobs = [],
  liveTotal,
  liveFresh,
  liveBand,
  liveExcluded,
  ageHours,
  scoringConfig,
  verticals,
  trackingStatus,
  searchTerms = [],
  pinned = false,
  note = null,
  tags = [],
  tagCatalog = [],
  onTrackingChange,
  onTogglePin,
  onMuteCompany,
  onSaveNote,
  onToggleTag,
  onAddCustomTag,
  onSelectJob,
  onClose,
  renderSignalsExtra,
  renderCrmExtra,
  renderHeaderExtra,
}: RoleDrawerProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [activeTab, setActiveTab] = useState<DrawerTab>('overview');
  const [jdMode, setJdMode] = useState<'excerpt' | 'full'>('excerpt');
  const [noteDraft, setNoteDraft] = useState('');
  const [customTagInput, setCustomTagInput] = useState('');

  const roleKey = job ? stableRoleKey(job) : '';

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (job) {
      if (!el.open) el.showModal();
    } else if (el.open) {
      el.close();
    }
  }, [job]);

  useEffect(() => {
    if (job) {
      setActiveTab('overview');
      setJdMode('excerpt');
      setCustomTagInput('');
    }
  }, [job?.id]);

  useEffect(() => {
    if (job) {
      setNoteDraft(note?.text || '');
    }
  }, [job?.id, note?.text]);

  const signals = useMemo(() => (job ? extractJdSignals(job) : null), [job]);
  const similarRoles = useMemo(
    () => (job && allJobs.length > 0 ? findSimilarRoles(job, allJobs, 5) : []),
    [job, allJobs]
  );

  const availableTags = useMemo(() => {
    const s = new Set<string>([...STARTER_TAGS, ...tagCatalog, ...tags]);
    return Array.from(s);
  }, [tagCatalog, tags]);

  const jdHighlightTerms = useMemo(() => {
    const combined = new Set<string>(searchTerms.map((t) => t.trim()).filter((t) => t.length >= 2));
    if (job) {
      for (const tool of job.matched.priority_tools || []) combined.add(tool);
    }
    return Array.from(combined).sort((a, b) => b.length - a.length);
  }, [searchTerms, job]);

  if (!job || !signals) {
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

  const jdText =
    jdMode === 'full'
      ? job.description || job.excerpt || 'No full description body captured yet.'
      : job.excerpt || job.description || 'No description body captured yet.';

  const hasFullDistinct = Boolean(job.description && job.excerpt && job.description.length > job.excerpt.length + 40);

  const handleSubmitCustomTag = () => {
    const clean = customTagInput.trim().slice(0, 28);
    if (!clean || !onAddCustomTag) return;
    onAddCustomTag(roleKey, clean);
    setCustomTagInput('');
  };

  return (
    <dialog
      ref={dialogRef}
      data-testid="role-drawer"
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
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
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
                {signals.compensation && (
                  <span
                    data-testid="drawer-comp-pill"
                    className="px-1.5 py-0.5 rounded bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 text-[10px] font-mono font-bold"
                  >
                    {signals.compensation}
                  </span>
                )}
                {signals.experience && (
                  <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 text-[10px] font-mono font-semibold">
                    {signals.experience}
                  </span>
                )}
                {signals.employmentType && (
                  <span className="px-1.5 py-0.5 rounded bg-sky-100 dark:bg-sky-950/60 text-sky-800 dark:text-sky-300 text-[10px] font-semibold">
                    {signals.employmentType}
                  </span>
                )}
                {signals.timezoneHint && (
                  <span className="px-1.5 py-0.5 rounded bg-violet-100 dark:bg-violet-950/60 text-violet-800 dark:text-violet-300 text-[10px] font-semibold">
                    {signals.timezoneHint}
                  </span>
                )}
              </div>
              {tags.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1">
                  {tags.map((t) => (
                    <span
                      key={t}
                      className="px-2 py-0.5 rounded-full bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300 text-[10px] font-semibold"
                    >
                      {t}
                    </span>
                  ))}
                </div>
              )}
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

          {/* Score & Tracking Action Bar */}
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex items-baseline gap-2.5">
              <div className="font-mono tabular text-2xl font-bold text-slate-950 dark:text-white">
                {liveTotal}
                <span className="text-xs font-normal text-slate-400">/100</span>
              </div>
              <span
                className={`text-xs font-semibold ${
                  liveExcluded
                    ? 'text-rose-600 dark:text-rose-400'
                    : liveBand === 'Tier 1'
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : liveBand === 'Tier 2'
                        ? 'text-sky-700 dark:text-sky-400'
                        : 'text-amber-700 dark:text-amber-400'
                }`}
              >
                {liveExcluded ? `Excluded: ${liveExcluded.replace(/_/g, ' ')}` : liveBand || 'Qualified'}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {onTogglePin && (
                <button
                  type="button"
                  onClick={() => onTogglePin(job)}
                  title={pinned ? 'Unpin role' : 'Pin priority role'}
                  aria-label={pinned ? 'Unpin role' : 'Pin role'}
                  className={`h-8 w-8 rounded-md border flex items-center justify-center transition-colors ${
                    pinned
                      ? 'border-amber-400 bg-amber-50 dark:bg-amber-950/40 text-amber-600 dark:text-amber-400'
                      : 'border-slate-300 dark:border-slate-700 text-slate-500 hover:text-amber-600'
                  }`}
                >
                  {pinned ? <PinOff className="w-3.5 h-3.5" /> : <Pin className="w-3.5 h-3.5" />}
                </button>
              )}
              {onMuteCompany && (
                <button
                  type="button"
                  onClick={() => {
                    onMuteCompany(job.company);
                    onClose();
                  }}
                  title={`Mute all roles from ${job.company}`}
                  aria-label={`Mute ${job.company}`}
                  className="h-8 w-8 rounded-md border border-slate-300 dark:border-slate-700 flex items-center justify-center text-slate-500 hover:text-amber-600 transition-colors"
                >
                  <Ban className="w-3.5 h-3.5" />
                </button>
              )}
              {renderHeaderExtra?.(job)}
              <select
                id="drawer-track-select"
                aria-label="Tracking status"
                value={trackingStatus}
                onChange={(e) => onTrackingChange(job.id, e.target.value as TrackingStatus)}
                className="h-8 px-2 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs font-medium text-slate-800 dark:text-slate-100"
              >
                <option value="new">New</option>
                <option value="saved">Saved</option>
                <option value="applied">Applied</option>
                <option value="skipped">Skipped</option>
              </select>
              {applyHref && (
                <a
                  href={applyHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="h-8 px-3 rounded-md bg-emerald-700 hover:bg-emerald-800 dark:bg-emerald-600 dark:hover:bg-emerald-500 text-white text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap"
                >
                  <span>{isLinkedinApply ? 'LinkedIn' : 'Apply'}</span>
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
              )}
            </div>
          </div>

          {/* Drawer Tabs */}
          <div className="mt-3 -mb-4 flex items-center gap-4 text-xs font-semibold">
            {(
              [
                ['overview', 'Overview'],
                ['jd', 'JD & Signals'],
                ['notes', `Notes & Tags${note?.text ? ' •' : ''}`],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                data-testid={`drawer-tab-${id}`}
                onClick={() => setActiveTab(id)}
                className={`pb-2.5 border-b-2 transition-colors ${
                  activeTab === id
                    ? 'border-emerald-700 dark:border-emerald-400 text-slate-950 dark:text-white'
                    : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {/* Scrollable body */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-5">
          {activeTab === 'overview' && (
            <>
              {/* JD Tool Priority Matrix */}
              <section>
                <div className="flex items-center justify-between mb-2">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    JD Tool Priority Stack (SAS &gt; SQL &gt; Py &gt; XL &gt; PBI &gt; AWS)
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
                        className={`p-2 rounded-md border ${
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
                        <div className="mt-1 text-xs font-bold text-slate-900 dark:text-white">{tool}</div>
                      </div>
                    );
                  })}
                </div>
                {job.matched.secondary_tools.length > 0 && (
                  <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
                    Secondary tools:{' '}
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

              {/* Similar Roles Recommender */}
              {similarRoles.length > 0 && (
                <section className="pt-3 border-t border-slate-200 dark:border-slate-800">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
                    Similar Active Roles
                  </h3>
                  <div className="space-y-1.5" data-testid="similar-roles-list">
                    {similarRoles.map((sim) => (
                      <button
                        key={sim.job.id}
                        type="button"
                        onClick={() => onSelectJob?.(sim.job)}
                        className="w-full text-left p-2.5 rounded-md border border-slate-200 dark:border-slate-800 hover:border-emerald-500 dark:hover:border-emerald-600 bg-slate-50/50 dark:bg-slate-950/40 transition-colors flex items-center justify-between gap-3"
                      >
                        <div className="min-w-0">
                          <div className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                            {sim.job.title}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                            {sim.job.company} · {sim.sharedTools.length > 0 ? sim.sharedTools.join(', ') : sim.job.remote_label}
                          </div>
                        </div>
                        <div className="text-right shrink-0 font-mono tabular">
                          <div className="text-xs font-bold text-emerald-700 dark:text-emerald-400">
                            {sim.similarityPct}% match
                          </div>
                          <div className="text-[10px] text-slate-400">{sim.job.score?.total ?? 0}/100</div>
                        </div>
                      </button>
                    ))}
                  </div>
                </section>
              )}

              {/* Freshness & Provenance */}
              <section className="pt-3 border-t border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400 space-y-1">
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
                  Freshness &amp; Source Provenance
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
            </>
          )}

          {activeTab === 'jd' && (
            <>
              {/* Extracted Signals Grid */}
              <section className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                <div className="p-2.5 rounded-md border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/50">
                  <div className="text-[10px] font-bold uppercase text-slate-400">Compensation</div>
                  <div className="mt-1 font-mono font-semibold text-slate-900 dark:text-slate-100">
                    {signals.compensation || 'Not disclosed'}
                  </div>
                </div>
                <div className="p-2.5 rounded-md border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/50">
                  <div className="text-[10px] font-bold uppercase text-slate-400">Experience</div>
                  <div className="mt-1 font-mono font-semibold text-slate-900 dark:text-slate-100">
                    {signals.experience || 'Not specified'}
                  </div>
                </div>
                <div className="p-2.5 rounded-md border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/50">
                  <div className="text-[10px] font-bold uppercase text-slate-400">Type</div>
                  <div className="mt-1 font-semibold text-slate-900 dark:text-slate-100">
                    {signals.employmentType || 'Standard'}
                  </div>
                </div>
                <div className="p-2.5 rounded-md border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/50">
                  <div className="text-[10px] font-bold uppercase text-slate-400">Timezone</div>
                  <div className="mt-1 font-semibold text-slate-900 dark:text-slate-100">
                    {signals.timezoneHint || 'Not specified'}
                  </div>
                </div>
              </section>

              {renderSignalsExtra?.(job)}

              {/* Domain & Techniques */}
              {(job.matched.core.length > 0 || job.matched.techniques.length > 0) && (
                <section className="pt-2 border-t border-slate-200 dark:border-slate-800 text-xs">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1.5">
                    Credit Risk Analytics Signals
                  </h3>
                  {job.matched.core.length > 0 && (
                    <p className="text-slate-700 dark:text-slate-300">
                      <span className="text-slate-400">Domain: </span>
                      {job.matched.core.join(' · ')}
                    </p>
                  )}
                  {job.matched.techniques.length > 0 && (
                    <p className="mt-1 text-slate-700 dark:text-slate-300">
                      <span className="text-slate-400">Methods: </span>
                      {job.matched.techniques.join(' · ')}
                    </p>
                  )}
                </section>
              )}

              {/* JD Reader with Excerpt / Full Toggle + Reading Time + Tool Highlighting */}
              <section className="pt-2 border-t border-slate-200 dark:border-slate-800">
                <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5">
                  <div className="flex items-center gap-2">
                    <FileText className="w-3.5 h-3.5 text-slate-400" />
                    <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                      Job Description
                    </h3>
                    {signals.wordCount > 0 && (
                      <span className="text-[11px] font-mono text-slate-400">
                        {signals.wordCount} words · ~{signals.readMinutes} min read
                      </span>
                    )}
                  </div>
                  <div
                    data-testid="jd-mode-toggle"
                    className="inline-flex rounded border border-slate-200 dark:border-slate-700 overflow-hidden text-[11px] font-semibold"
                  >
                    <button
                      type="button"
                      onClick={() => setJdMode('excerpt')}
                      className={`px-2 py-0.5 ${
                        jdMode === 'excerpt'
                          ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950'
                          : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      Excerpt
                    </button>
                    <button
                      type="button"
                      onClick={() => setJdMode('full')}
                      disabled={!hasFullDistinct && !job.description}
                      className={`px-2 py-0.5 disabled:opacity-40 ${
                        jdMode === 'full'
                          ? 'bg-emerald-700 text-white'
                          : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      Full JD
                    </button>
                  </div>
                </div>
                <div className="p-3.5 rounded-md border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/40 text-xs leading-relaxed text-slate-700 dark:text-slate-300 whitespace-pre-line">
                  <HighlightText text={jdText} terms={jdHighlightTerms} />
                </div>
              </section>
            </>
          )}

          {activeTab === 'notes' && (
            <>
              {/* Personal Role Notes */}
              <section className="space-y-2">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5">
                    <StickyNote className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                    <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                      Personal Notes
                    </h3>
                  </div>
                  {note?.updatedAt && (
                    <span className="text-[11px] font-mono text-slate-400">
                      Saved {formatUtcAndIst(note.updatedAt)}
                    </span>
                  )}
                </div>
                <textarea
                  data-testid="role-note-input"
                  rows={4}
                  value={noteDraft}
                  onChange={(e) => setNoteDraft(e.target.value)}
                  onBlur={() => onSaveNote?.(roleKey, noteDraft)}
                  placeholder="Write interview angle, recruiter context, compensation expectations…"
                  className="w-full p-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-600"
                />
                <div className="flex justify-end">
                  <button
                    type="button"
                    data-testid="save-note-btn"
                    onClick={() => onSaveNote?.(roleKey, noteDraft)}
                    className="h-7 px-3 rounded bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold"
                  >
                    Save Note
                  </button>
                </div>
              </section>

              {/* Custom Tags */}
              <section className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2.5">
                <div className="flex items-center gap-1.5">
                  <Tag className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400" />
                  <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    Custom Tags
                  </h3>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {availableTags.map((tag) => {
                    const active = tags.includes(tag);
                    return (
                      <button
                        key={tag}
                        type="button"
                        onClick={() => onToggleTag?.(roleKey, tag)}
                        className={`px-2.5 py-1 rounded-full border text-xs font-semibold transition-colors ${
                          active
                            ? 'border-emerald-700 bg-emerald-700 text-white'
                            : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-600 dark:text-slate-300 hover:border-emerald-500'
                        }`}
                      >
                        {tag}
                      </button>
                    );
                  })}
                </div>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    data-testid="add-custom-tag-input"
                    value={customTagInput}
                    onChange={(e) => setCustomTagInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') handleSubmitCustomTag();
                    }}
                    placeholder="Create custom tag (e.g. Dream Role)"
                    className="flex-1 h-8 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs"
                  />
                  <button
                    type="button"
                    data-testid="add-custom-tag-btn"
                    onClick={handleSubmitCustomTag}
                    className="h-8 px-3 rounded-md border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold inline-flex items-center gap-1"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Add
                  </button>
                </div>
              </section>

              {renderCrmExtra?.(job, roleKey)}
            </>
          )}
        </div>
      </div>
    </dialog>
  );
}

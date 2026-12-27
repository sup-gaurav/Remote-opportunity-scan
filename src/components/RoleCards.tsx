import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Clock, ExternalLink, Plus, Star, X } from 'lucide-react';
import type { ScoredJobRecord } from '../scanner/types';
import { resolveDirectApplyUrl } from '../scanner/scoring';
import { formatAgeHours, formatUtcAndIst, safeExternalUrl, type TrackingStatus } from '../utils/format';
import { PROFILE_SKILL_CATALOG, type UpfrontCardInfo } from '../utils/jdSignals';
import { HighlightText } from './HighlightText';

interface ScoreBadgeProps {
  score: number;
  band: string | null;
  excluded?: string | null;
  size?: 'md' | 'sm';
}

export function ScoreBadge({ score, band, excluded, size = 'md' }: ScoreBadgeProps) {
  const tierShort = excluded
    ? 'EX'
    : band === 'Tier 1'
      ? 'T1'
      : band === 'Tier 2'
        ? 'T2'
        : band === 'Tier 3'
          ? 'T3'
          : '—';

  const tone = excluded
    ? 'bg-rose-100 text-rose-800 dark:bg-rose-950/60 dark:text-rose-300'
    : band === 'Tier 1' || (!band && score >= 80)
      ? 'bg-emerald-800 text-white dark:bg-emerald-600'
      : band === 'Tier 2' || (!band && score >= 70)
        ? 'bg-emerald-100 text-emerald-900 dark:bg-emerald-950/70 dark:text-emerald-200'
        : 'bg-slate-100 text-slate-800 dark:bg-slate-800 dark:text-slate-200';

  const dim = size === 'md' ? 'w-12 h-12 rounded-xl' : 'w-11 h-11 rounded-lg';

  return (
    <div
      data-testid="score-badge"
      className={`${dim} ${tone} flex flex-col items-center justify-center shrink-0 font-mono tabular leading-none select-none`}
    >
      <span className={size === 'md' ? 'text-base font-bold' : 'text-[15px] font-bold'}>{score}</span>
      <span className="text-[10px] font-semibold opacity-90 mt-0.5">{tierShort}</span>
    </div>
  );
}

interface FreshnessPillProps {
  freshness: UpfrontCardInfo['freshness'];
  originalPostedAt?: string | null;
}

export function FreshnessPill({ freshness, originalPostedAt }: FreshnessPillProps) {
  if (freshness.kind === 'repost') {
    return (
      <span
        data-testid="repost-badge"
        title={
          originalPostedAt
            ? `Originally posted: ${formatUtcAndIst(originalPostedAt)}`
            : 'Detected repost'
        }
        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-950/70 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300 text-[11px] font-semibold whitespace-nowrap"
      >
        <Clock className="w-3 h-3 shrink-0" />
        <span>Repost</span>
      </span>
    );
  }
  if (freshness.kind === 'verified') {
    return (
      <span
        data-testid="freshness-pill"
        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300 text-[11px] font-medium whitespace-nowrap"
      >
        <CheckCircle2 className="w-3 h-3 shrink-0" />
        <span>Verified fresh</span>
      </span>
    );
  }
  return (
    <span
      data-testid="freshness-pill"
      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 text-[11px] font-medium whitespace-nowrap"
    >
      <Clock className="w-3 h-3 shrink-0" />
      <span>Fresh · one source</span>
    </span>
  );
}

interface SkillPillsProps {
  matched: string[];
  missing: string[];
  maxMatched?: number;
  maxMissing?: number;
}

export function SkillPills({
  matched,
  missing,
  maxMatched = 5,
  maxMissing = 4,
}: SkillPillsProps) {
  const shownMatched = matched.slice(0, maxMatched);
  const extraMatched = matched.slice(maxMatched);
  const shownMissing = missing.slice(0, maxMissing);

  return (
    <>
      {shownMatched.map((sk) => (
        <span
          key={`ok-${sk}`}
          data-testid="matched-skill-pill"
          className="px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300 text-[11px] font-medium whitespace-nowrap"
        >
          {sk}
        </span>
      ))}
      {extraMatched.length > 0 && (
        <span
          title={`More matched skills: ${extraMatched.join(', ')}`}
          className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 text-[11px] font-mono font-semibold whitespace-nowrap"
        >
          +{extraMatched.length}
        </span>
      )}
      {shownMissing.map((sk) => (
        <span
          key={`gap-${sk}`}
          data-testid="missing-skill-pill"
          title={`Not in your profile skills: ${sk}`}
          className="px-1.5 py-0.5 rounded bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-[11px] font-medium whitespace-nowrap"
        >
          −{sk}
        </span>
      ))}
    </>
  );
}

interface TopRoleCardProps {
  rank?: number;
  job: ScoredJobRecord;
  info: UpfrontCardInfo;
  liveTotal: number;
  liveBand: string | null;
  liveExcluded: string | null;
  ageHours: number | null;
  trackingStatus: TrackingStatus;
  pinned: boolean;
  highlightTerms?: string[];
  top10Mode?: boolean;
  onSelectJob: (job: ScoredJobRecord) => void;
  onTogglePin: (job: ScoredJobRecord) => void;
  onSkipToggle: (job: ScoredJobRecord) => void;
}

export function TopRoleCard({
  rank,
  job,
  info,
  liveTotal,
  liveBand,
  liveExcluded,
  ageHours,
  trackingStatus,
  pinned,
  highlightTerms = [],
  top10Mode = false,
  onSelectJob,
  onTogglePin,
  onSkipToggle,
}: TopRoleCardProps) {
  const href = safeExternalUrl(resolveDirectApplyUrl(job));
  const isNew = ageHours !== null && ageHours <= 24 && !job.reposted;

  return (
    <article
      data-testid={top10Mode ? 'top10-role-card' : 'role-grid-card'}
      className={`rounded-xl border p-4 bg-white dark:bg-slate-900 flex items-start gap-3.5 transition-colors hover:border-emerald-300 dark:hover:border-emerald-800 ${
        pinned
          ? 'border-amber-400 dark:border-amber-600'
          : 'border-slate-200 dark:border-slate-800'
      } ${liveExcluded ? 'opacity-65' : ''}`}
    >
      {rank !== undefined && (
        <div className="w-5 text-center font-mono tabular text-sm font-medium text-slate-400 pt-2.5 shrink-0">
          {rank}
        </div>
      )}

      <div className="flex-1 min-w-0">
        <div className="flex flex-col xl:flex-row xl:items-start justify-between gap-3">
          {/* Left: Title + Metadata + Upfront Pills */}
          <div className="min-w-0 flex-1">
            <button
              type="button"
              onClick={() => onSelectJob(job)}
              className="text-left text-[15px] font-bold text-slate-950 dark:text-white hover:text-emerald-700 dark:hover:text-emerald-400 leading-snug"
            >
              <HighlightText text={job.title} terms={highlightTerms} />
            </button>

            <div className="mt-1 text-xs text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
              <span className="font-semibold text-slate-800 dark:text-slate-200">
                <HighlightText text={job.company} terms={highlightTerms} />
              </span>
              <span>·</span>
              <span className={job.is_remote ? 'text-slate-600 dark:text-slate-300' : 'text-rose-600 dark:text-rose-400'}>
                {job.remote_label}
              </span>
              {(job.cities?.length ?? 0) > 1 && (
                <span
                  title={`All cities: ${job.cities.join(', ')}`}
                  className="px-1 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 text-[10px] font-mono font-semibold"
                >
                  +{job.cities.length - 1}
                </span>
              )}
              <span>·</span>
              <span className="font-mono tabular">{formatAgeHours(ageHours)}</span>
              {info.applicantsLabel && (
                <>
                  <span>·</span>
                  <span>{info.applicantsLabel}</span>
                </>
              )}
            </div>

            <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
              {isNew && (
                <span className="px-1.5 py-0.5 rounded bg-emerald-800 dark:bg-emerald-600 text-white text-[11px] font-bold whitespace-nowrap">
                  New
                </span>
              )}
              <FreshnessPill freshness={info.freshness} originalPostedAt={job.original_posted_at} />
              {job.tier && (
                <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 text-[11px] font-mono font-semibold whitespace-nowrap">
                  {job.tier}
                </span>
              )}
              {info.seniorityBadge && (
                <span className="px-1.5 py-0.5 rounded bg-sky-50 dark:bg-sky-950/50 border border-sky-200 dark:border-sky-800 text-sky-800 dark:text-sky-300 text-[11px] font-medium whitespace-nowrap">
                  {info.seniorityBadge}
                </span>
              )}
              {info.experienceBadge && (
                <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 text-[11px] font-mono whitespace-nowrap">
                  {info.experienceBadge}
                </span>
              )}
              {info.compensationBadge && (
                <span className="px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300 text-[11px] font-mono font-semibold whitespace-nowrap">
                  {info.compensationBadge}
                </span>
              )}
              <SkillPills matched={info.matchedSkills} missing={info.missingSkills} />
            </div>
          </div>

          {/* Right: Score Badge + Star + Skip + Apply */}
          <div className="flex items-center gap-2 shrink-0 pt-0.5">
            <ScoreBadge score={liveTotal} band={liveBand} excluded={liveExcluded} size="md" />
            <button
              type="button"
              onClick={() => onTogglePin(job)}
              aria-label={pinned ? `Unpin ${job.title}` : `Pin ${job.title}`}
              title={pinned ? 'Unpin role' : 'Star / pin role'}
              className={`w-8 h-8 rounded-lg flex items-center justify-center transition-colors ${
                pinned
                  ? 'text-amber-500 bg-amber-50 dark:bg-amber-950/40'
                  : 'text-slate-400 hover:text-amber-500 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <Star className={`w-4 h-4 ${pinned ? 'fill-current' : ''}`} />
            </button>
            <button
              type="button"
              data-testid={top10Mode ? 'top10-skip-btn' : undefined}
              onClick={() => onSkipToggle(job)}
              className="h-9 px-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:border-slate-300 dark:hover:border-slate-600 text-xs font-semibold text-slate-800 dark:text-slate-100 transition-colors"
            >
              {trackingStatus === 'skipped' ? 'Undo' : 'Skip'}
            </button>
            {href && (
              <a
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                className="h-9 px-3.5 rounded-lg bg-emerald-800 hover:bg-emerald-900 dark:bg-emerald-600 dark:hover:bg-emerald-500 text-white text-xs font-semibold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
              >
                <span>Apply</span>
                <ExternalLink className="w-3.5 h-3.5" />
              </a>
            )}
          </div>
        </div>
      </div>
    </article>
  );
}

interface ProfileFitModalProps {
  open: boolean;
  userSkills: string[];
  onToggleSkill: (skill: string) => void;
  onAddSkill: (skill: string) => void;
  onClose: () => void;
}

export function ProfileFitModal({
  open,
  userSkills,
  onToggleSkill,
  onAddSkill,
  onClose,
}: ProfileFitModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [customSkill, setCustomSkill] = useState('');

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

  const skillSet = new Set(userSkills.map((s) => s.toLowerCase()));
  const catalogSet = new Set(
    PROFILE_SKILL_CATALOG.flatMap((g) => g.skills.map((s) => s.toLowerCase()))
  );
  const customExtras = userSkills.filter((s) => !catalogSet.has(s.toLowerCase()));

  const submitCustom = () => {
    const clean = customSkill.trim().slice(0, 24);
    if (!clean) return;
    onAddSkill(clean);
    setCustomSkill('');
  };

  return (
    <dialog
      ref={dialogRef}
      data-testid="profile-fit-modal"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
      className="m-auto w-[calc(100%-2rem)] max-w-lg rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-2xl p-0 overflow-hidden"
    >
      <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
        <div>
          <h2 className="text-sm font-bold text-slate-950 dark:text-white">
            Your Skill Profile &amp; Fit Matching
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Selected skills appear as green pills; missing JD skills appear as red <span className="font-mono text-rose-600 dark:text-rose-400">−Skill</span> pills.
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close skill profile modal"
          className="p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="p-5 space-y-4 max-h-[70vh] overflow-y-auto">
        {PROFILE_SKILL_CATALOG.map((group) => (
          <div key={group.group}>
            <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
              {group.group}
            </h3>
            <div className="flex flex-wrap gap-1.5">
              {group.skills.map((skill) => {
                const active = skillSet.has(skill.toLowerCase());
                return (
                  <button
                    key={skill}
                    type="button"
                    data-testid={`profile-skill-${skill}`}
                    onClick={() => onToggleSkill(skill)}
                    className={`px-2.5 py-1 rounded-md border text-xs font-semibold transition-colors ${
                      active
                        ? 'border-emerald-700 bg-emerald-50 dark:bg-emerald-950/50 text-emerald-800 dark:text-emerald-300'
                        : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-500 dark:text-slate-400 hover:border-slate-400'
                    }`}
                  >
                    {active ? skill : `−${skill}`}
                  </button>
                );
              })}
            </div>
          </div>
        ))}

        {customExtras.length > 0 && (
          <div>
            <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
              Custom Profile Skills
            </h3>
            <div className="flex flex-wrap gap-1.5">
              {customExtras.map((skill) => (
                <button
                  key={skill}
                  type="button"
                  onClick={() => onToggleSkill(skill)}
                  className="px-2.5 py-1 rounded-md border border-emerald-700 bg-emerald-50 dark:bg-emerald-950/50 text-emerald-800 dark:text-emerald-300 text-xs font-semibold inline-flex items-center gap-1"
                >
                  <span>{skill}</span>
                  <X className="w-3 h-3" />
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="pt-3 border-t border-slate-200 dark:border-slate-800 flex items-center gap-2">
          <input
            type="text"
            value={customSkill}
            onChange={(e) => setCustomSkill(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submitCustom();
            }}
            placeholder="Add custom skill (e.g. Moody's, CreditLens)"
            className="flex-1 h-8 px-2.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs"
          />
          <button
            type="button"
            onClick={submitCustom}
            className="h-8 px-3 rounded-md bg-emerald-800 hover:bg-emerald-900 text-white text-xs font-semibold inline-flex items-center gap-1"
          >
            <Plus className="w-3.5 h-3.5" />
            Add
          </button>
        </div>
      </div>
    </dialog>
  );
}

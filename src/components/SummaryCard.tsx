import type { ScanStatus, SiteConfig } from '../scanner/types';
import { FRESH_HOURS, RECENT_HOURS, type summarizeRoles } from '../utils/summary';

interface SummaryCardProps {
  summary: ReturnType<typeof summarizeRoles>;
  status: ScanStatus;
  config: SiteConfig;
}

export function SummaryCard({ summary, status, config }: SummaryCardProps) {
  const { linkedin, ats, remote_boards: boards } = status.sources;
  const bandMin = (label: string) => config.scoring.bands.find((b) => b.label === label)?.min ?? 0;
  const tier1Min = bandMin('Tier 1');

  const cells: { value: string | number; label: string; detail: string }[] = [
    {
      value: summary.fresh,
      label: `Fresh roles, last ${FRESH_HOURS}h`,
      detail: `${summary.recent} within ${RECENT_HOURS}h`,
    },
    { value: summary.verifiedFresh, label: 'Verified fresh', detail: '2+ platforms or under 12h' },
    { value: summary.tier1, label: 'Tier 1', detail: `Score ${tier1Min}+` },
    { value: summary.tier2, label: 'Tier 2', detail: `Score ${bandMin('Tier 2')}–${tier1Min - 1}` },
    {
      value: summary.employersHiring,
      label: 'Target employers hiring',
      detail: `of ${config.employers.length} tracked, ${RECENT_HOURS}h`,
    },
    {
      value: `${linkedin.ok}/${linkedin.queries}`,
      label: 'LinkedIn queries answered',
      detail: `${boards ? `${boards.ok}/${boards.configured} job boards · ` : ''}${
        ats.answered_24h === undefined
          ? `${ats.answered ?? ats.ok}/${ats.configured} portals`
          : `${ats.answered_24h}/${ats.configured} portals in 24h`
      }`,
    },
  ];

  return (
    <section
      aria-label="Scan summary"
      data-testid="summary-card"
      className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-px overflow-hidden rounded-2xl border border-slate-300 dark:border-slate-700 bg-slate-200 dark:bg-slate-800"
    >
      {cells.map((cell, i) => (
        <div
          key={cell.label}
          className={`p-5 ${
            i === 0 ? 'bg-emerald-50 dark:bg-emerald-950' : 'bg-white dark:bg-slate-900'
          }`}
        >
          <div
            className={`font-mono tabular text-2xl sm:text-3xl font-bold leading-none ${
              i === 0 ? 'text-emerald-800 dark:text-emerald-300' : 'text-slate-950 dark:text-white'
            }`}
          >
            {cell.value}
          </div>
          <div className="mt-2 text-sm font-medium text-slate-900 dark:text-slate-100">{cell.label}</div>
          <div className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">{cell.detail}</div>
        </div>
      ))}
    </section>
  );
}

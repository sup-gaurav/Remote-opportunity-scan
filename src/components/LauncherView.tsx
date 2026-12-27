import { useMemo, useState } from 'react';
import { CheckCircle2, ExternalLink } from 'lucide-react';
import type { ScanStatus, SiteConfig, VerticalId } from '../scanner/types';
import { buildLinkedinRemoteUrl, buildNaukriRemoteUrl } from '../scanner/scoring';
import { loadManualChecks, safeExternalUrl, saveManualChecks } from '../utils/format';

interface LauncherViewProps {
  config: SiteConfig;
  status: ScanStatus;
}

export function LauncherView({ config, status }: LauncherViewProps) {
  const [verticalFilter, setVerticalFilter] = useState<VerticalId | 'all'>('all');
  const [checkedAt, setCheckedAt] = useState<Record<string, string>>(() => loadManualChecks());

  const queryStatusMap = useMemo(
    () => new Map(status.queries.map((q) => [q.id, q])),
    [status.queries]
  );

  const groupedQueries = useMemo(() => {
    const groups = new Map<string, typeof config.search.linkedin.skill_queries>();
    for (const q of config.search.linkedin.skill_queries) {
      if (verticalFilter !== 'all' && q.vertical !== verticalFilter && q.vertical !== 'all_verticals') {
        continue;
      }
      const list = groups.get(q.set) || [];
      list.push(q);
      groups.set(q.set, list);
    }
    return Array.from(groups.entries());
  }, [config.search.linkedin.skill_queries, verticalFilter]);

  const naukriList = useMemo(() => {
    return config.search.naukri.skill_searches.filter(
      (n) => verticalFilter === 'all' || n.vertical === verticalFilter || n.vertical === 'all_verticals'
    );
  }, [config.search.naukri.skill_searches, verticalFilter]);

  const markChecked = (platformId: string) => {
    const next = { ...checkedAt, [platformId]: new Date().toISOString() };
    setCheckedAt(next);
    saveManualChecks(next);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-base font-bold text-slate-950 dark:text-white">
            Vertical Remote Search Launcher
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Pre-built Remote queries (LinkedIn f_WT=2 · Naukri wfhType=2) organized by Credit Risk Analytics vertical and SAS &gt; SQL &gt; Python &gt; Excel focus
          </p>
        </div>

        <select
          value={verticalFilter}
          onChange={(e) => setVerticalFilter(e.target.value as VerticalId | 'all')}
          aria-label="Filter launcher by vertical"
          className="h-8 px-3 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium"
        >
          <option value="all">All {config.verticals.length} Verticals</option>
          {config.verticals.map((v) => (
            <option key={v.id} value={v.id}>
              {v.name}
            </option>
          ))}
        </select>
      </div>

      {/* LinkedIn Remote Vertical Queries */}
      <section className="space-y-3">
        <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
          LinkedIn Remote Queries (f_WT=2 · Last 24h &amp; 72h)
        </h2>
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          {groupedQueries.map(([setName, items]) => (
            <div
              key={setName}
              className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-lg overflow-hidden"
            >
              <div className="px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 text-xs font-bold text-slate-900 dark:text-white">
                {setName}
              </div>
              <div className="divide-y divide-slate-100 dark:divide-slate-800/80">
                {items.map((sq) => {
                  const last = queryStatusMap.get(sq.id);
                  const url24 = buildLinkedinRemoteUrl(sq.keywords, sq.location, 86400);
                  const url72 = buildLinkedinRemoteUrl(sq.keywords, sq.location, 259200);
                  return (
                    <div key={sq.id} className="p-3.5 flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                          <span className="font-mono text-slate-400 mr-1.5">{sq.id}</span>
                          {sq.label}
                        </div>
                        <div className="mt-1 text-[11px] font-mono text-slate-500 dark:text-slate-400">
                          Tools: {sq.tool_focus.join(' > ')} · {sq.location}
                          {last && ` · Last scan: ${last.returned} (${last.state})`}
                        </div>
                      </div>
                      <div className="flex items-center gap-2.5 text-[11px] font-semibold shrink-0">
                        <a
                          href={url24}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-emerald-700 dark:text-emerald-400 hover:underline inline-flex items-center gap-0.5"
                        >
                          24h <ExternalLink className="w-3 h-3" />
                        </a>
                        <a
                          href={url72}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-slate-600 dark:text-slate-300 hover:underline"
                        >
                          72h
                        </a>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Naukri Remote Searches */}
      <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-lg overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800">
          <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
            Naukri.com Remote / Work-From-Home Searches (wfhType=2)
          </h2>
          <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
            Naukri blocks the scanner, so the scan can only read your Naukri job alert emails (set-up is in the README). Use these links to search Naukri directly.
          </p>
        </div>
        <div className="divide-y divide-slate-100 dark:divide-slate-800/80">
          {naukriList.map((item) => (
            <div key={item.id} className="px-4 py-2.5 flex items-center justify-between gap-3 text-xs">
              <div>
                <span className="font-mono text-slate-400 mr-2">{item.id}</span>
                <span className="font-semibold text-slate-900 dark:text-slate-100">{item.label}</span>
              </div>
              <a
                href={buildNaukriRemoteUrl(item.k, item.experience)}
                target="_blank"
                rel="noopener noreferrer"
                className="font-semibold text-emerald-700 dark:text-emerald-400 hover:underline inline-flex items-center gap-1 shrink-0"
              >
                Open Remote Search <ExternalLink className="w-3 h-3" />
              </a>
            </div>
          ))}
        </div>
      </section>

      {/* Manual Cadence Platforms */}
      <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-lg overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800">
          <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
            Recurring Remote Platforms (Manual Check Cadence)
          </h2>
        </div>
        <div className="divide-y divide-slate-100 dark:divide-slate-800/80">
          {config.search.manual_platforms.map((plat) => {
            const lastIso = checkedAt[plat.id];
            const daysSince = lastIso ? Math.floor((Date.now() - Date.parse(lastIso)) / 86_400_000) : null;
            const due = daysSince === null || daysSince >= plat.cadence_days;
            return (
              <div
                key={plat.id}
                className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs"
              >
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <span className="font-bold text-slate-900 dark:text-white">{plat.name}</span>
                    <span className="text-slate-400">·</span>
                    <span className="text-slate-500 dark:text-slate-400">{plat.cadence}</span>
                    <span className="text-slate-400">·</span>
                    <span className={due ? 'font-semibold text-amber-600 dark:text-amber-400' : 'text-emerald-700 dark:text-emerald-400 font-medium'}>
                      {daysSince === null ? 'Due for check' : due ? `Due (${daysSince}d ago)` : `Checked ${daysSince === 0 ? 'today' : `${daysSince}d ago`}`}
                    </span>
                  </div>
                  <div className="text-slate-600 dark:text-slate-300">{plat.why}</div>
                  <div className="flex flex-wrap gap-3 pt-0.5">
                    {plat.links.map((lk) => {
                      const href = safeExternalUrl(lk.url);
                      if (!href) return null;
                      return (
                        <a
                          key={lk.label}
                          href={href}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="font-semibold text-emerald-700 dark:text-emerald-400 hover:underline inline-flex items-center gap-1"
                        >
                          {lk.label} <ExternalLink className="w-3 h-3" />
                        </a>
                      );
                    })}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => markChecked(plat.id)}
                  className="h-8 px-3 rounded-md border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 inline-flex items-center gap-1.5 shrink-0 self-start sm:self-center"
                >
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400" />
                  <span>Mark checked</span>
                </button>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}

import { useMemo, useState } from 'react';
import { ExternalLink, Search } from 'lucide-react';
import type { QueryStatusRecord, ScanStatus, ScoredJobRecord, SiteConfig } from '../scanner/types';
import { buildLinkedinRemoteUrl, buildNaukriRemoteUrl } from '../scanner/scoring';
import { safeExternalUrl } from '../utils/format';

interface EmployersViewProps {
  config: SiteConfig;
  status: ScanStatus;
  jobs: ScoredJobRecord[];
}

export function EmployersView({ config, status, jobs }: EmployersViewProps) {
  const [category, setCategory] = useState<string>('all');
  const [batchFilter, setBatchFilter] = useState<string>('all');
  const [atsFilter, setAtsFilter] = useState<'all' | 'ats' | 'linkedin'>('all');
  const [remoteFriendlyOnly, setRemoteFriendlyOnly] = useState(false);
  const [hiringOnly, setHiringOnly] = useState(false);
  const [search, setSearch] = useState('');

  const nowMs = Date.now();
  const totalBatches = status.batches?.length || 6;

  // Index live LinkedIn company auto-scan results by employer_id
  const liQueryByEmpId = useMemo(() => {
    const map = new Map<string, QueryStatusRecord>();
    for (const q of status.queries || []) {
      if (q.employer_id) {
        map.set(q.employer_id, q);
      }
    }
    return map;
  }, [status.queries]);

  // Compute each employer's effective batch assignment (matching liveScanner round-robin)
  const batchByEmpId = useMemo(() => {
    const map = new Map<string, number>();
    if (totalBatches === 3) {
      config.employers.forEach((e, idx) => {
        map.set(e.id, e.batch ?? ((idx % 3) + 1));
      });
      return map;
    }
    let wdIdx = 0;
    let otherAtsIdx = 0;
    let nonAtsIdx = 0;
    for (const e of config.employers) {
      if (e.ats_type === 'workday') {
        map.set(e.id, (wdIdx % totalBatches) + 1);
        wdIdx += 1;
      } else if (e.ats_type) {
        map.set(e.id, (otherAtsIdx % totalBatches) + 1);
        otherAtsIdx += 1;
      } else {
        map.set(e.id, (nonAtsIdx % totalBatches) + 1);
        nonAtsIdx += 1;
      }
    }
    return map;
  }, [config.employers, totalBatches]);

  const statsByEmp = useMemo(() => {
    const map = new Map<string, { total: number; h30: number; h72: number; sasCount: number }>();
    for (const j of jobs) {
      if (j.excluded || j.closed || !j.employer_id) continue;
      const cur = map.get(j.employer_id) || { total: 0, h30: 0, h72: 0, sasCount: 0 };
      cur.total += 1;
      if (j.matched.priority_tools.includes('SAS')) cur.sasCount += 1;
      if (j.posted_at) {
        const hrs = (nowMs - Date.parse(j.posted_at)) / 3_600_000;
        if (hrs <= 30) cur.h30 += 1;
        if (hrs <= 72) cur.h72 += 1;
      }
      map.set(j.employer_id, cur);
    }
    return map;
  }, [jobs, nowMs]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return config.employers.filter((emp) => {
      if (category !== 'all' && emp.category !== category) return false;
      if (batchFilter !== 'all' && String(batchByEmpId.get(emp.id) ?? '') !== batchFilter) return false;
      if (atsFilter === 'ats' && !emp.ats_type) return false;
      if (atsFilter === 'linkedin' && emp.ats_type) return false;
      if (remoteFriendlyOnly && !emp.remote_friendly) return false;
      const st = statsByEmp.get(emp.id);
      if (hiringOnly && (!st || st.total === 0)) return false;
      if (q && !`${emp.name} ${emp.focus} ${emp.tier}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [config.employers, category, batchFilter, batchByEmpId, atsFilter, remoteFriendlyOnly, hiringOnly, search, statsByEmp]);

  const totalLiveAts = useMemo(
    () => config.employers.filter((e) => Boolean(e.ats_type)).length,
    [config.employers]
  );
  const totalLinkedinAuto = config.employers.length - totalLiveAts;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-base font-bold text-slate-950 dark:text-white">
            Target Remote Credit Risk Analytics Employers ({config.employers.length})
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Showing {filtered.length} of {config.employers.length} employers · {totalLiveAts} live ATS feeds + {totalLinkedinAuto} LinkedIn Auto · {totalBatches} concurrent batches (auto LinkedIn fallback for throttled ATS)
          </p>
        </div>
      </div>

      <div className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-lg overflow-hidden">
        <div className="p-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center gap-3">
          <div className="relative flex-1 min-w-[200px]">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search employer or risk focus…"
              className="w-full h-8 pl-8 pr-3 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs"
            />
          </div>
          <select
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            aria-label="Filter employer category"
            className="h-8 px-2.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs"
          >
            <option value="all">All Categories</option>
            {Object.entries(config.categories).map(([code, name]) => (
              <option key={code} value={code}>
                {code}: {name}
              </option>
            ))}
          </select>
          <select
            value={batchFilter}
            onChange={(e) => setBatchFilter(e.target.value)}
            aria-label="Filter employer batch"
            className="h-8 px-2.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs"
          >
            <option value="all">All Batches ({totalBatches})</option>
            {Array.from({ length: totalBatches }, (_, i) => i + 1).map((b) => (
              <option key={b} value={String(b)}>
                Batch {b}
              </option>
            ))}
          </select>
          <select
            value={atsFilter}
            onChange={(e) => setAtsFilter(e.target.value as 'all' | 'ats' | 'linkedin')}
            aria-label="Filter scan source type"
            className="h-8 px-2.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs"
          >
            <option value="all">All Auto Sources</option>
            <option value="ats">Live ATS Feed ({totalLiveAts})</option>
            <option value="linkedin">LinkedIn Auto ({totalLinkedinAuto})</option>
          </select>
          <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300 cursor-pointer">
            <input
              type="checkbox"
              checked={remoteFriendlyOnly}
              onChange={(e) => setRemoteFriendlyOnly(e.target.checked)}
              className="rounded border-slate-300 text-emerald-700"
            />
            <span>Remote-friendly only</span>
          </label>
          <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300 cursor-pointer">
            <input
              type="checkbox"
              checked={hiringOnly}
              onChange={(e) => setHiringOnly(e.target.checked)}
              className="rounded border-slate-300 text-emerald-700"
            />
            <span>Active remote roles only</span>
          </label>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                <th className="py-2.5 pl-4 pr-2 w-10">#</th>
                <th className="py-2.5 px-3">Employer &amp; Focus</th>
                <th className="py-2.5 px-3">Tier</th>
                <th className="py-2.5 px-3">Scan Source</th>
                <th className="py-2.5 px-3 text-right">30h / 72h / All</th>
                <th className="py-2.5 pl-3 pr-4 text-right">One-Click Remote Launch</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
              {filtered.map((emp) => {
                const counts = statsByEmp.get(emp.id) || { total: 0, h30: 0, h72: 0, sasCount: 0 };
                const atsStat = status.ats[emp.id];
                const liStat = liQueryByEmpId.get(emp.id);
                const effBatch = batchByEmpId.get(emp.id) ?? emp.batch;
                const liHref = buildLinkedinRemoteUrl(
                  emp.linkedin_keywords || `"${emp.query}" AND ("credit risk analytics" OR "credit risk")`,
                  'India',
                  86400
                );
                const nkHref = buildNaukriRemoteUrl(`${emp.query} credit risk analytics`);
                const careerHref = safeExternalUrl(emp.careers_url);

                return (
                  <tr key={emp.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                    <td className="py-2.5 pl-4 pr-2 font-mono tabular text-slate-400">{emp.n}</td>
                    <td className="py-2.5 px-3">
                      <div className="font-semibold text-slate-900 dark:text-slate-100">
                        {emp.name}
                        {emp.remote_friendly && (
                          <span className="ml-2 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                            · Remote-friendly
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">{emp.focus}</div>
                    </td>
                    <td className="py-2.5 px-3 font-mono whitespace-nowrap text-slate-700 dark:text-slate-300">
                      <span>{emp.tier}</span>
                      {effBatch && (
                        <span className="ml-1.5 px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-[10px] font-semibold text-slate-600 dark:text-slate-300">
                          B{effBatch}
                        </span>
                      )}
                    </td>
                    <td className="py-2.5 px-3 whitespace-nowrap">
                      {emp.ats_type ? (
                        <div>
                          <span className="font-mono text-slate-800 dark:text-slate-200">{emp.ats_type}</span>
                          {atsStat?.state === 'ok' ? (
                            <span className="ml-1.5 text-[11px] font-mono text-emerald-700 dark:text-emerald-400">
                              · ok{atsStat.returned > 0 ? ` (${atsStat.returned})` : ''}
                            </span>
                          ) : liStat && (liStat.state === 'ok' || liStat.state === 'partial') ? (
                            <span
                              title={`ATS returned ${atsStat?.state || 'error'}; automatically scanned via LinkedIn`}
                              className="ml-1.5 text-[11px] font-mono text-emerald-700 dark:text-emerald-400"
                            >
                              → linkedin · {liStat.state}{liStat.returned > 0 ? ` (${liStat.returned})` : ''}
                            </span>
                          ) : atsStat ? (
                            <span className="ml-1.5 text-[11px] font-mono text-amber-600 dark:text-amber-400">
                              · {atsStat.state}
                            </span>
                          ) : (
                            <span className="ml-1.5 text-[11px] font-mono text-slate-400">· auto</span>
                          )}
                        </div>
                      ) : liStat ? (
                        <div>
                          <span className="font-mono text-slate-800 dark:text-slate-200">linkedin</span>
                          <span
                            className={`ml-1.5 text-[11px] font-mono ${
                              liStat.state === 'ok' || liStat.state === 'partial'
                                ? 'text-emerald-700 dark:text-emerald-400'
                                : 'text-amber-600 dark:text-amber-400'
                            }`}
                          >
                            · {liStat.state}{liStat.returned > 0 ? ` (${liStat.returned})` : ''}
                          </span>
                        </div>
                      ) : (
                        <div>
                          <span className="font-mono text-slate-800 dark:text-slate-200">linkedin</span>
                          <span className="ml-1.5 text-[11px] font-mono text-emerald-700 dark:text-emerald-400">
                            · auto
                          </span>
                        </div>
                      )}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular whitespace-nowrap">
                      <span className={counts.total > 0 ? 'font-bold text-emerald-700 dark:text-emerald-400' : 'text-slate-400'}>
                        {counts.h30} / {counts.h72} / {counts.total}
                      </span>
                    </td>
                    <td className="py-2.5 pl-3 pr-4 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-3 text-[11px] font-semibold">
                        <a
                          href={liHref}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-emerald-700 dark:text-emerald-400 hover:underline inline-flex items-center gap-0.5"
                        >
                          LI Remote 24h <ExternalLink className="w-3 h-3" />
                        </a>
                        <a
                          href={nkHref}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-slate-600 dark:text-slate-300 hover:underline"
                        >
                          Naukri WFH
                        </a>
                        {careerHref && (
                          <a
                            href={careerHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-slate-500 dark:text-slate-400 hover:underline"
                          >
                            Careers
                          </a>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

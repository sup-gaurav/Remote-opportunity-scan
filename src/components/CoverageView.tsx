import { useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { ScanStatus } from '../scanner/types';
import { formatUtcAndIst } from '../utils/format';

interface CoverageViewProps {
  status: ScanStatus;
}

export function CoverageView({ status }: CoverageViewProps) {
  const [openSection, setOpenSection] = useState<'skill' | 'company' | 'ats' | 'boards' | null>('boards');

  const skillQueries = status.queries.filter((q) => q.kind === 'skill');
  const companyQueries = status.queries.filter((q) => q.kind === 'company');
  const atsEntries = Object.entries(status.ats);
  const remoteBoardEntries = Object.entries(status.remote_boards || {});
  const batches = status.batches || [];

  const stateTone = (st: string) => {
    if (st === 'ok') return 'text-emerald-700 dark:text-emerald-400';
    if (st === 'partial' || st === 'capped' || st === 'manual') return 'text-amber-600 dark:text-amber-400';
    return 'text-rose-600 dark:text-rose-400';
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-base font-bold text-slate-950 dark:text-white">
          6-Phase Scan Coverage &amp; Gap Audit
        </h1>
        <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">{status.coverage_note}</p>
      </div>

      {/* 3-Batch Parallel Execution Summary */}
      {batches.length > 0 && (
        <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-lg overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800">
            <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              {batches.length}-Batch Parallel Execution Summary
            </h2>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  <th className="py-2.5 pl-4 pr-2">Batch</th>
                  <th className="py-2.5 px-3">State</th>
                  <th className="py-2.5 px-3 text-right">Employers</th>
                  <th className="py-2.5 px-3 text-right">ATS OK</th>
                  <th className="py-2.5 px-3 text-right">Remote Boards</th>
                  <th className="py-2.5 px-3 text-right">LinkedIn OK</th>
                  <th className="py-2.5 px-3 text-right">Observations</th>
                  <th className="py-2.5 pl-3 pr-4 text-right">Duration</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80 font-mono tabular">
                {batches.map((b) => (
                  <tr key={b.batch}>
                    <td className="py-2.5 pl-4 pr-2 font-semibold text-slate-900 dark:text-slate-100">
                      B{b.batch}/{b.total_batches}
                    </td>
                    <td className={`py-2.5 px-3 font-semibold uppercase ${stateTone(b.state)}`}>{b.state}</td>
                    <td className="py-2.5 px-3 text-right">{b.employers_assigned}</td>
                    <td className="py-2.5 px-3 text-right">
                      {b.ats_ok}/{b.ats_attempted}
                    </td>
                    <td className="py-2.5 px-3 text-right">
                      {b.remote_boards_ok}/{b.remote_boards_attempted}
                    </td>
                    <td className="py-2.5 px-3 text-right">
                      {b.linkedin_queries_ok}/{b.linkedin_queries_attempted}
                    </td>
                    <td className="py-2.5 px-3 text-right font-bold text-emerald-700 dark:text-emerald-400">
                      {b.observations}
                    </td>
                    <td className="py-2.5 pl-3 pr-4 text-right text-slate-500">{b.duration_seconds}s</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* 6-Phase Execution Ledger */}
      <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-lg overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
            Latest Run Phases ({status.trigger})
          </h2>
          <span className="font-mono tabular text-xs text-slate-500 dark:text-slate-400">
            Finished: {formatUtcAndIst(status.finished)} · {status.duration_seconds}s
          </span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                <th className="py-2.5 pl-4 pr-2 w-14">Phase</th>
                <th className="py-2.5 px-3">Stage</th>
                <th className="py-2.5 px-3">Outcome</th>
                <th className="py-2.5 px-3">Detail</th>
                <th className="py-2.5 pl-3 pr-4 text-right">Duration</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
              {status.phases.map((p) => (
                <tr key={String(p.id)}>
                  <td className="py-2.5 pl-4 pr-2 font-mono tabular text-slate-400">P{p.id}</td>
                  <td className="py-2.5 px-3 font-semibold text-slate-900 dark:text-slate-100">{p.name}</td>
                  <td className={`py-2.5 px-3 font-mono font-semibold uppercase ${stateTone(p.state)}`}>
                    {p.state}
                  </td>
                  <td className="py-2.5 px-3 text-slate-600 dark:text-slate-300">
                    {p.queries !== undefined && `${p.completed ?? 0}/${p.queries} queries ok`}
                    {p.portals !== undefined && `${p.responded ?? 0}/${p.portals} ATS feeds responded`}
                    {p.unique_roles !== undefined && `${p.unique_roles} deduplicated roles`}
                    {p.reason && ` ${p.reason}`}
                    {p.note && ` · ${p.note}`}
                  </td>
                  <td className="py-2.5 pl-3 pr-4 text-right font-mono tabular text-slate-500 dark:text-slate-400">
                    {p.seconds !== undefined ? `${p.seconds}s` : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Run History (6-hour cadence audit) */}
      <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-lg overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800">
          <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
            6-Hour Run History
          </h2>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                <th className="py-2.5 pl-4 pr-3">Started</th>
                <th className="py-2.5 px-3">Trigger</th>
                <th className="py-2.5 px-3 text-right">30h / 72h Qualified</th>
                <th className="py-2.5 px-3 text-right">LinkedIn Queries OK</th>
                <th className="py-2.5 px-3 text-right">ATS OK</th>
                <th className="py-2.5 pl-3 pr-4 text-right">Duration</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80 font-mono tabular">
              {[...status.history].reverse().map((h, i) => (
                <tr key={`${h.started}-${i}`}>
                  <td className="py-2.5 pl-4 pr-3 font-sans text-slate-800 dark:text-slate-200">
                    {formatUtcAndIst(h.started)}
                  </td>
                  <td className="py-2.5 px-3 text-slate-500 dark:text-slate-400">{h.trigger}</td>
                  <td className="py-2.5 px-3 text-right font-bold text-emerald-700 dark:text-emerald-400">
                    {h.qualified_primary} / {h.qualified_secondary}
                  </td>
                  <td className="py-2.5 px-3 text-right text-slate-700 dark:text-slate-300">
                    {h.linkedin_ok}/{h.linkedin_queries}
                  </td>
                  <td className="py-2.5 px-3 text-right text-slate-700 dark:text-slate-300">{h.ats_ok}</td>
                  <td className="py-2.5 pl-3 pr-4 text-right text-slate-500">{h.duration_seconds}s</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Collapsible Source Breakdown Tables */}
      <div className="space-y-3">
        {/* Established Remote Job Publishing Feeds */}
        {remoteBoardEntries.length > 0 && (
          <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-lg overflow-hidden">
            <button
              type="button"
              onClick={() => setOpenSection(openSection === 'boards' ? null : 'boards')}
              className="w-full px-4 py-3 flex items-center justify-between text-xs font-bold text-slate-900 dark:text-white hover:bg-slate-50 dark:hover:bg-slate-800/40"
            >
              <span>
                Established Remote Job Publishing Feeds ({remoteBoardEntries.length}) ·{' '}
                <span className="font-mono text-emerald-700 dark:text-emerald-400">
                  {remoteBoardEntries.filter(([, b]) => b.state === 'ok').length} ok
                </span>
              </span>
              {openSection === 'boards' ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
            </button>
            {openSection === 'boards' && (
              <div className="overflow-x-auto border-t border-slate-200 dark:border-slate-800">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 text-[11px] uppercase text-slate-500">
                      <th className="py-2 pl-4 pr-3">Platform</th>
                      <th className="py-2 px-3">Batch</th>
                      <th className="py-2 px-3">State</th>
                      <th className="py-2 px-3 text-right">Returned</th>
                      <th className="py-2 px-3 text-right">Remote Matched</th>
                      <th className="py-2 pl-3 pr-4 text-right">Time</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                    {remoteBoardEntries.map(([id, b]) => (
                      <tr key={id}>
                        <td className="py-2 pl-4 pr-3 font-medium text-slate-800 dark:text-slate-200">{b.name}</td>
                        <td className="py-2 px-3 font-mono text-slate-500">B{b.batch}</td>
                        <td className={`py-2 px-3 font-mono font-semibold ${stateTone(b.state)}`}>
                          {b.state}
                          {b.error && <span className="ml-1.5 font-sans font-normal text-slate-400">({b.error})</span>}
                        </td>
                        <td className="py-2 px-3 text-right font-mono tabular">{b.returned}</td>
                        <td className="py-2 px-3 text-right font-mono tabular">{b.remote_matched}</td>
                        <td className="py-2 pl-3 pr-4 text-right font-mono tabular text-slate-500">{b.seconds}s</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}

        {/* Vertical & Skill Queries */}
        <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-lg overflow-hidden">
          <button
            type="button"
            onClick={() => setOpenSection(openSection === 'skill' ? null : 'skill')}
            className="w-full px-4 py-3 flex items-center justify-between text-xs font-bold text-slate-900 dark:text-white hover:bg-slate-50 dark:hover:bg-slate-800/40"
          >
            <span>
              Vertical &amp; Tool Skill Queries ({skillQueries.length}) ·{' '}
              <span className="font-mono text-emerald-700 dark:text-emerald-400">
                {skillQueries.filter((q) => q.state === 'ok').length} ok
              </span>
            </span>
            {openSection === 'skill' ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
          </button>
          {openSection === 'skill' && (
            <div className="overflow-x-auto border-t border-slate-200 dark:border-slate-800">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 text-[11px] uppercase text-slate-500">
                    <th className="py-2 pl-4 pr-2">ID</th>
                    <th className="py-2 px-3">Vertical Query</th>
                    <th className="py-2 px-3">State</th>
                    <th className="py-2 pl-3 pr-4 text-right">Returned</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                  {skillQueries.map((q) => (
                    <tr key={q.id}>
                      <td className="py-2 pl-4 pr-2 font-mono text-slate-400">{q.id}</td>
                      <td className="py-2 px-3 text-slate-800 dark:text-slate-200">{q.label}</td>
                      <td className={`py-2 px-3 font-mono font-semibold ${stateTone(q.state)}`}>{q.state}</td>
                      <td className="py-2 pl-3 pr-4 text-right font-mono tabular">{q.returned}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {/* Public ATS Career Portals */}
        <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-lg overflow-hidden">
          <button
            type="button"
            onClick={() => setOpenSection(openSection === 'ats' ? null : 'ats')}
            className="w-full px-4 py-3 flex items-center justify-between text-xs font-bold text-slate-900 dark:text-white hover:bg-slate-50 dark:hover:bg-slate-800/40"
          >
            <span>
              Public ATS Career Portal Feeds ({atsEntries.length}) ·{' '}
              <span className="font-mono text-emerald-700 dark:text-emerald-400">
                {atsEntries.filter(([, a]) => a.state === 'ok').length} ok
              </span>
            </span>
            {openSection === 'ats' ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
          </button>
          {openSection === 'ats' && (
            <div className="overflow-x-auto border-t border-slate-200 dark:border-slate-800">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 text-[11px] uppercase text-slate-500">
                    <th className="py-2 pl-4 pr-3">Employer</th>
                    <th className="py-2 px-3">Vendor</th>
                    <th className="py-2 px-3">State</th>
                    <th className="py-2 px-3 text-right">Remote Matched</th>
                    <th className="py-2 pl-3 pr-4 text-right">Time</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                  {atsEntries.map(([id, ats]) => (
                    <tr key={id}>
                      <td className="py-2 pl-4 pr-3 font-medium text-slate-800 dark:text-slate-200">{ats.name}</td>
                      <td className="py-2 px-3 font-mono text-slate-500">{ats.type}</td>
                      <td className={`py-2 px-3 font-mono font-semibold ${stateTone(ats.state)}`}>
                        {ats.state}
                        {ats.error && <span className="ml-1.5 font-sans font-normal text-slate-400">({ats.error})</span>}
                      </td>
                      <td className="py-2 px-3 text-right font-mono tabular">{ats.remote_matched ?? ats.returned ?? 0}</td>
                      <td className="py-2 pl-3 pr-4 text-right font-mono tabular text-slate-500">
                        {ats.seconds !== undefined ? `${ats.seconds}s` : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {/* Company Queries */}
        <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-lg overflow-hidden">
          <button
            type="button"
            onClick={() => setOpenSection(openSection === 'company' ? null : 'company')}
            className="w-full px-4 py-3 flex items-center justify-between text-xs font-bold text-slate-900 dark:text-white hover:bg-slate-50 dark:hover:bg-slate-800/40"
          >
            <span>
              LinkedIn Remote Company Queries ({companyQueries.length}) ·{' '}
              <span className="font-mono text-emerald-700 dark:text-emerald-400">
                {companyQueries.filter((q) => q.state === 'ok').length} ok
              </span>
            </span>
            {openSection === 'company' ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
          </button>
          {openSection === 'company' && (
            <div className="overflow-x-auto border-t border-slate-200 dark:border-slate-800">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 text-[11px] uppercase text-slate-500">
                    <th className="py-2 pl-4 pr-2">ID</th>
                    <th className="py-2 px-3">Employer</th>
                    <th className="py-2 px-3">Mode</th>
                    <th className="py-2 px-3">State</th>
                    <th className="py-2 pl-3 pr-4 text-right">Returned</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                  {companyQueries.map((q) => (
                    <tr key={q.id}>
                      <td className="py-2 pl-4 pr-2 font-mono text-slate-400">{q.id}</td>
                      <td className="py-2 px-3 text-slate-800 dark:text-slate-200">{q.label}</td>
                      <td className="py-2 px-3 font-mono text-slate-500">{q.mode || 'keyword'}</td>
                      <td className={`py-2 px-3 font-mono font-semibold ${stateTone(q.state)}`}>{q.state}</td>
                      <td className="py-2 pl-3 pr-4 text-right font-mono tabular">{q.returned}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

import { useMemo, useState } from 'react';
import { Check, Clock, Copy, Download, Save } from 'lucide-react';
import type { PriorityToolKey, ScanStatus, SiteConfig } from '../scanner/types';
import { generateGitHubWorkflows } from '../scanner/workflows';
import { formatCountdown, formatUtcAndIst } from '../utils/format';

interface LogicViewProps {
  config: SiteConfig;
  status: ScanStatus;
  onUpdateScoring: (patch: {
    remote_only?: boolean;
    tool_points?: Partial<Record<PriorityToolKey, number>>;
    threshold?: number;
    credit_threshold?: number;
  }) => Promise<void>;
  onToggleSchedule: (enabled: boolean) => Promise<void>;
}

export function LogicView({ config, status, onUpdateScoring, onToggleSchedule }: LogicViewProps) {
  const initialTools = Object.fromEntries(
    config.scoring.tool_priority.map((t) => [t.key, t.points])
  ) as Record<PriorityToolKey, number>;

  const [toolPoints, setToolPoints] = useState<Record<PriorityToolKey, number>>(initialTools);
  const [remoteOnly, setRemoteOnly] = useState(config.scoring.remote_only);
  const [threshold, setThreshold] = useState(config.scoring.threshold);
  const [creditThreshold, setCreditThreshold] = useState(
    config.scoring.credit_lane?.threshold ?? config.scoring.threshold
  );
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [activeYaml, setActiveYaml] = useState<'scanYml' | 'pagesYml'>('scanYml');
  const [copied, setCopied] = useState(false);

  const workflows = useMemo(() => generateGitHubWorkflows(config), [config]);
  const currentYamlText = workflows[activeYaml];
  const currentYamlName = activeYaml === 'scanYml' ? 'scan.yml' : 'pages.yml';

  const handleSaveWeights = async () => {
    setSaving(true);
    setSavedNotice(false);
    try {
      await onUpdateScoring({
        remote_only: remoteOnly,
        tool_points: toolPoints,
        threshold,
        credit_threshold: creditThreshold,
      });
      setSavedNotice(true);
      setTimeout(() => setSavedNotice(false), 2500);
    } finally {
      setSaving(false);
    }
  };

  const handleCopyYaml = async () => {
    try {
      await navigator.clipboard.writeText(currentYamlText);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Ignore clipboard failures in restricted environments
    }
  };

  const handleDownloadYaml = () => {
    const blob = new Blob([currentYamlText], { type: 'text/yaml;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = currentYamlName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const w = config.scoring.weights;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-base font-bold text-slate-950 dark:text-white">
          Scoring Logic, Verticals &amp; 3-Hour Automation
        </h1>
        <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
          Every score on the Shortlist is computed deterministically from these rules. Adjust tool weights or remote gating below to rescore immediately.
        </p>
      </div>

      {/* Formula + Live Tool Priority Tuner */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-lg p-5 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              JD Tool Priority Weights (SAS &gt; SQL &gt; Python &gt; Excel &gt; Power BI &gt; AWS)
            </h2>
            <span className="font-mono tabular text-xs font-semibold text-emerald-700 dark:text-emerald-400">
              Total: {Object.values(toolPoints).reduce((sum, v) => sum + (v || 0), 0)} pts
            </span>
          </div>

          <div className="space-y-3">
            {config.scoring.tool_priority.map((tool) => (
              <div key={tool.key} className="space-y-1">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-bold text-slate-900 dark:text-white">
                    Priority {tool.rank} · {tool.label}
                  </span>
                  <span className="font-mono tabular font-bold text-emerald-700 dark:text-emerald-400">
                    +{toolPoints[tool.key]} pts
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={15}
                  value={toolPoints[tool.key]}
                  onChange={(e) =>
                    setToolPoints((prev) => ({ ...prev, [tool.key]: Number(e.target.value) }))
                  }
                  aria-label={`${tool.label} priority weight`}
                  className="w-full accent-emerald-700"
                />
                <p className="text-[11px] text-slate-500 dark:text-slate-400">{tool.rationale}</p>
              </div>
            ))}
          </div>

          <div className="pt-3 border-t border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
            <label className="inline-flex items-center gap-2 text-xs font-semibold text-slate-800 dark:text-slate-200 cursor-pointer">
              <input
                type="checkbox"
                checked={remoteOnly}
                onChange={(e) => setRemoteOnly(e.target.checked)}
                className="rounded border-slate-300 text-emerald-700"
              />
              <span>Strict Remote-Only Mode (exclude onsite/hybrid)</span>
            </label>

            <div className="flex items-center gap-2 text-xs">
              <label className="text-slate-500" htmlFor="credit-cutoff">Credit risk cut-off:</label>
              <input
                id="credit-cutoff"
                type="number"
                min={30}
                max={90}
                value={creditThreshold}
                onChange={(e) => setCreditThreshold(Number(e.target.value))}
                className="w-16 h-7 px-2 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono tabular text-xs"
              />
              <label className="text-slate-500" htmlFor="data-cutoff">Data/BI cut-off:</label>
              <input
                id="data-cutoff"
                type="number"
                min={30}
                max={90}
                value={threshold}
                onChange={(e) => setThreshold(Number(e.target.value))}
                className="w-16 h-7 px-2 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono tabular text-xs"
              />
            </div>
          </div>

          <div className="flex items-center justify-between pt-2">
            <span className="text-xs text-emerald-700 dark:text-emerald-400 font-medium">
              {savedNotice ? 'Scoring rules updated & archive rescored.' : ''}
            </span>
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSaveWeights()}
              className="h-8 px-3.5 rounded-md bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50"
            >
              <Save className="w-3.5 h-3.5" />
              <span>{saving ? 'Rescoring…' : 'Apply & Rescore Archive'}</span>
            </button>
          </div>
        </section>

        {/* Composite Formula & 3h Schedule Card */}
        <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-lg p-5 space-y-4">
          <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
            100-Point Composite Scoring Formula
          </h2>
          <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 font-mono text-xs text-slate-800 dark:text-slate-200 leading-relaxed">
            SCORE = min(cap, Role({w.role}) + Tools({w.tools}) + Domain({w.domain}) + Employer({w.employer}) + Seniority({w.seniority}) + Remote({w.remote}) + Freshness({w.freshness}))
          </div>

          <div className="grid grid-cols-3 gap-2 text-xs">
            {config.scoring.bands.map((b) => (
              <div
                key={b.label}
                className="p-2.5 rounded-md border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-950/40"
              >
                <div className="font-bold text-slate-900 dark:text-white">{b.label}</div>
                <div className="font-mono tabular text-emerald-700 dark:text-emerald-400 font-semibold">
                  {b.range}
                </div>
                <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">{b.meaning}</div>
              </div>
            ))}
          </div>

          {/* 3-Hour Schedule Control */}
          <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2.5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Clock className="w-4 h-4 text-emerald-700 dark:text-emerald-400" />
                <span className="text-xs font-bold text-slate-900 dark:text-white">
                  Automatic 3-Hour Odd-Time Scan Schedule
                </span>
              </div>
              <button
                type="button"
                onClick={() => void onToggleSchedule(!status.auto_schedule_enabled)}
                className={`h-7 px-3 rounded-md text-xs font-semibold border ${
                  status.auto_schedule_enabled
                    ? 'border-emerald-600 text-emerald-700 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-950/40'
                    : 'border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                }`}
              >
                {status.auto_schedule_enabled ? 'Enabled (Every 3h)' : 'Paused'}
              </button>
            </div>
            <div className="text-xs text-slate-600 dark:text-slate-300 space-y-1 font-mono tabular">
              <div>Cron (UTC): {config.search.schedule.cron_utc} · 01:47, 04:47, 07:47, 10:47, 13:47, 16:47, 19:47 &amp; 22:47 UTC (01:17, 04:17, 07:17, 10:17, 13:17, 16:17, 19:17 &amp; 22:17 IST)</div>
              <div>
                Next automatic scan:{' '}
                {status.auto_schedule_enabled
                  ? `${formatCountdown(status.next_auto_run)} · ${formatUtcAndIst(status.next_auto_run)}`
                  : 'Paused'}
              </div>
            </div>
          </div>
        </section>
      </div>

      {/* 5 Verticals Taxonomy */}
      <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-lg overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800">
          <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
            {config.verticals.length} Target Verticals (Credit Risk, Analytics &amp; Data Engineering)
          </h2>
        </div>
        <div className="divide-y divide-slate-100 dark:divide-slate-800/80 text-xs">
          {config.verticals.map((v, i) => (
            <div key={v.id} className="p-4 flex flex-col sm:flex-row sm:items-start justify-between gap-2">
              <div>
                <div className="font-bold text-slate-900 dark:text-white">
                  <span className="font-mono text-slate-400 mr-2">V{i + 1}</span>
                  {v.name}
                </div>
                <p className="mt-1 text-slate-600 dark:text-slate-300 max-w-2xl">{v.description}</p>
              </div>
              <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400 shrink-0">
                {v.keyFocus.join(' · ')}
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Exclusions */}
      <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-lg overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800">
          <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
            Exclusion &amp; Remote-Only Gates
          </h2>
        </div>
        <div className="divide-y divide-slate-100 dark:divide-slate-800/80 text-xs">
          {config.scoring.exclusions.map((ex) => (
            <div key={ex.id} className="px-4 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-1">
              <div>
                <span className="font-mono text-rose-600 dark:text-rose-400 font-semibold mr-2">{ex.id}</span>
                <span className="font-medium text-slate-900 dark:text-slate-100">{ex.label}</span>
              </div>
              {ex.kept_when && (
                <span className="text-[11px] text-slate-500 dark:text-slate-400">{ex.kept_when}</span>
              )}
            </div>
          ))}
        </div>
      </section>

      {/* Exportable 6-Hour GitHub Actions Workflows */}
      <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-lg overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              GitHub Actions 6-Hour Workflow Export (.github/workflows/)
            </h2>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
              Drop these into your GitHub repository to run the exact same remote-only 6-hour scan schedule on GitHub Actions.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <div className="inline-flex rounded-md border border-slate-200 dark:border-slate-700 overflow-hidden">
              {(
                [
                  ['scanYml', 'scan.yml'],
                  ['pagesYml', 'pages.yml'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setActiveYaml(key)}
                  className={`h-7 px-2.5 text-[11px] font-mono font-semibold ${
                    activeYaml === key
                      ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950'
                      : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => void handleCopyYaml()}
              className="h-7 px-2.5 rounded-md border border-slate-200 dark:border-slate-700 text-xs font-semibold inline-flex items-center gap-1 hover:bg-slate-50 dark:hover:bg-slate-800"
            >
              {copied ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
              <span>{copied ? 'Copied' : 'Copy'}</span>
            </button>
            <button
              type="button"
              onClick={handleDownloadYaml}
              className="h-7 px-2.5 rounded-md border border-slate-200 dark:border-slate-700 text-xs font-semibold inline-flex items-center gap-1 hover:bg-slate-50 dark:hover:bg-slate-800"
            >
              <Download className="w-3 h-3" />
              <span>Download</span>
            </button>
          </div>
        </div>
        <pre className="p-4 text-[11px] font-mono leading-relaxed text-slate-700 dark:text-slate-300 bg-slate-50 dark:bg-slate-950 overflow-x-auto max-h-80">
          {currentYamlText}
        </pre>
      </section>
    </div>
  );
}

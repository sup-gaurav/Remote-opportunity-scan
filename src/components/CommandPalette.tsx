import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Command,
  ExternalLink,
  Keyboard,
  Moon,
  Radar,
  Search,
  SlidersHorizontal,
  Sun,
  X,
} from 'lucide-react';
import type { EmployerRecord, ScoredJobRecord } from '../scanner/types';
import type { NavTab } from './TopBar';
import type { SavedFilterPreset } from '../utils/workspaceStore';

export interface PaletteItem {
  id: string;
  group: string;
  label: string;
  subtitle?: string;
  keywords?: string;
  action: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  jobs: ScoredJobRecord[];
  employers: EmployerRecord[];
  presets: SavedFilterPreset[];
  theme: 'light' | 'dark';
  onTabChange: (tab: NavTab) => void;
  onToggleTheme: () => void;
  onSelectJob: (job: ScoredJobRecord) => void;
  onApplyPreset: (preset: SavedFilterPreset) => void;
  onOpenShortcuts: () => void;
  onOpenScanModal: () => void;
  onSearchCompany?: (company: string) => void;
  extraActions?: PaletteItem[];
}

export function CommandPalette({
  open,
  onClose,
  jobs,
  employers,
  presets,
  theme,
  onTabChange,
  onToggleTheme,
  onSelectJob,
  onApplyPreset,
  onOpenShortcuts,
  onOpenScanModal,
  onSearchCompany,
  extraActions = [],
}: CommandPaletteProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open) {
      setQuery('');
      setActiveIndex(0);
      if (!el.open) el.showModal();
      setTimeout(() => inputRef.current?.focus(), 20);
    } else if (el.open) {
      el.close();
    }
  }, [open]);

  const allItems = useMemo<PaletteItem[]>(() => {
    const navItems: PaletteItem[] = [
      { id: 'nav-shortlist', group: 'Navigate', label: 'Go to Shortlist', subtitle: 'Qualified remote roles & filters', action: () => onTabChange('shortlist') },
      { id: 'nav-employers', group: 'Navigate', label: 'Go to Employers', subtitle: `${employers.length} tracked employers`, action: () => onTabChange('employers') },
      { id: 'nav-launcher', group: 'Navigate', label: 'Go to Launcher', subtitle: 'LinkedIn & Naukri remote searches', action: () => onTabChange('launcher') },
      { id: 'nav-coverage', group: 'Navigate', label: 'Go to Coverage', subtitle: '6-phase scan health & boards', action: () => onTabChange('coverage') },
      { id: 'nav-logic', group: 'Navigate', label: 'Go to Logic & schedule', subtitle: 'Scoring weights & schedule', action: () => onTabChange('logic') },
    ];

    const quickActions: PaletteItem[] = [
      ...extraActions,
      {
        id: 'act-theme',
        group: 'Actions',
        label: theme === 'dark' ? 'Switch to Light Mode' : 'Switch to Dark Mode',
        subtitle: 'Toggle dashboard color theme',
        action: onToggleTheme,
      },
      {
        id: 'act-shortcuts',
        group: 'Actions',
        label: 'Show Keyboard Shortcuts (?)',
        subtitle: 'Navigation and triage keys',
        action: onOpenShortcuts,
      },
      {
        id: 'act-scan',
        group: 'Actions',
        label: 'Open Refresh / Scan Dialog',
        subtitle: 'Refresh feed or inspect GitHub Actions',
        action: onOpenScanModal,
      },
    ];

    const presetItems: PaletteItem[] = presets.map((p) => ({
      id: `preset-${p.id}`,
      group: 'Saved Presets',
      label: `Apply Preset: ${p.name}`,
      subtitle: p.searchQuery || 'Saved filter configuration',
      action: () => {
        onTabChange('shortlist');
        onApplyPreset(p);
      },
    }));

    const q = query.trim().toLowerCase();
    const jobSource = jobs.filter((j) => !j.closed && !j.excluded);
    const matchingJobs = (q
      ? jobSource.filter((j) =>
          `${j.title} ${j.company} ${(j.matched.priority_tools || []).join(' ')}`
            .toLowerCase()
            .includes(q)
        )
      : jobSource
    )
      .slice(0, q ? 10 : 5)
      .map<PaletteItem>((j) => ({
        id: `job-${j.id}`,
        group: 'Roles',
        label: j.title,
        subtitle: `${j.company} · ${j.score?.total ?? 0}/100 · ${j.remote_label}`,
        keywords: `${j.company} ${(j.matched.priority_tools || []).join(' ')}`,
        action: () => {
          onTabChange('shortlist');
          onSelectJob(j);
        },
      }));

    const matchingEmployers = q
      ? employers
          .filter((e) => `${e.name} ${e.focus}`.toLowerCase().includes(q))
          .slice(0, 6)
          .map<PaletteItem>((e) => ({
            id: `emp-${e.id}`,
            group: 'Employers',
            label: e.name,
            subtitle: `${e.category} · Tier ${e.tier}`,
            action: () => {
              if (onSearchCompany) {
                onSearchCompany(e.name);
              } else {
                onTabChange('employers');
              }
            },
          }))
      : [];

    const combined = [...navItems, ...presetItems, ...quickActions, ...matchingJobs, ...matchingEmployers];
    if (!q) return combined;
    return combined.filter((item) =>
      `${item.group} ${item.label} ${item.subtitle || ''} ${item.keywords || ''}`
        .toLowerCase()
        .includes(q)
    );
  }, [
    query,
    jobs,
    employers,
    presets,
    theme,
    extraActions,
    onTabChange,
    onToggleTheme,
    onSelectJob,
    onApplyPreset,
    onOpenShortcuts,
    onOpenScanModal,
    onSearchCompany,
  ]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  if (!open) {
    return <dialog ref={dialogRef} className="hidden" />;
  }

  const runSelected = (item: PaletteItem | undefined) => {
    if (!item) return;
    onClose();
    item.action();
  };

  return (
    <dialog
      ref={dialogRef}
      data-testid="command-palette"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
      className="m-auto mt-16 w-[calc(100%-2rem)] max-w-xl rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-2xl p-0 overflow-hidden"
    >
      <div className="flex items-center gap-2.5 px-4 py-3 border-b border-slate-200 dark:border-slate-800">
        <Search className="w-4 h-4 text-slate-400 shrink-0" />
        <input
          ref={inputRef}
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setActiveIndex((i) => Math.min(allItems.length - 1, i + 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setActiveIndex((i) => Math.max(0, i - 1));
            } else if (e.key === 'Enter') {
              e.preventDefault();
              runSelected(allItems[activeIndex]);
            }
          }}
          placeholder="Jump to tab, role, employer, preset, or command…"
          aria-label="Command palette search"
          className="flex-1 bg-transparent text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none"
        />
        <button
          type="button"
          onClick={onClose}
          aria-label="Close command palette"
          className="p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="max-h-96 overflow-y-auto py-2">
        {allItems.length === 0 ? (
          <div className="py-10 text-center text-xs text-slate-500 dark:text-slate-400">
            No matching commands, roles, or employers.
          </div>
        ) : (
          allItems.map((item, idx) => {
            const active = idx === activeIndex;
            const showHeader = idx === 0 || allItems[idx - 1].group !== item.group;
            return (
              <div key={item.id}>
                {showHeader && (
                  <div className="px-4 pt-2 pb-1 text-[10px] font-bold uppercase tracking-wider text-slate-400">
                    {item.group}
                  </div>
                )}
                <button
                  type="button"
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => runSelected(item)}
                  className={`w-full px-4 py-2 text-left flex items-center justify-between gap-3 text-xs transition-colors ${
                    active
                      ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-900 dark:text-emerald-200'
                      : 'text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800/60'
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    {item.group === 'Navigate' && <Radar className="w-3.5 h-3.5 text-emerald-600 shrink-0" />}
                    {item.group === 'Actions' && (
                      item.id === 'act-theme'
                        ? (theme === 'dark' ? <Sun className="w-3.5 h-3.5 text-amber-500 shrink-0" /> : <Moon className="w-3.5 h-3.5 text-slate-500 shrink-0" />)
                        : item.id === 'act-shortcuts'
                          ? <Keyboard className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                          : <SlidersHorizontal className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                    )}
                    {item.group === 'Saved Presets' && <Command className="w-3.5 h-3.5 text-sky-600 shrink-0" />}
                    {item.group === 'Roles' && <ExternalLink className="w-3.5 h-3.5 text-emerald-600 shrink-0" />}
                    {item.group === 'Employers' && <Search className="w-3.5 h-3.5 text-slate-400 shrink-0" />}
                    <div className="min-w-0">
                      <div className="font-semibold truncate">{item.label}</div>
                      {item.subtitle && (
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                          {item.subtitle}
                        </div>
                      )}
                    </div>
                  </div>
                  {active && (
                    <span className="font-mono text-[10px] px-1.5 py-0.5 rounded border border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 shrink-0">
                      ↵
                    </span>
                  )}
                </button>
              </div>
            );
          })
        )}
      </div>

      <div className="px-4 py-2 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
        <span>↑/↓ navigate · Enter run · Esc close</span>
        <span className="font-mono">Ctrl / ⌘ + K</span>
      </div>
    </dialog>
  );
}

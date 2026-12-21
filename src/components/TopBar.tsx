import { Moon, Radar, RefreshCw, Sun } from 'lucide-react';

export type NavTab = 'shortlist' | 'employers' | 'launcher' | 'coverage' | 'logic';

interface TopBarProps {
  activeTab: NavTab;
  onTabChange: (tab: NavTab) => void;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  onOpenScanModal: () => void;
  isScanning: boolean;
  qualifiedCount: number;
}

const NAV_ITEMS: { id: NavTab; label: string }[] = [
  { id: 'shortlist', label: 'Shortlist' },
  { id: 'employers', label: 'Employers' },
  { id: 'launcher', label: 'Launcher' },
  { id: 'coverage', label: 'Coverage' },
  { id: 'logic', label: 'Logic & 12h' },
];

export function TopBar({
  activeTab,
  onTabChange,
  theme,
  onToggleTheme,
  onOpenScanModal,
  isScanning,
  qualifiedCount,
}: TopBarProps) {
  return (
    <header className="sticky top-0 z-30 border-b border-slate-200 dark:border-slate-800 bg-white/95 dark:bg-slate-950/95 backdrop-blur-sm">
      <div className="max-w-[1400px] mx-auto px-4 sm:px-6 h-14 flex items-center justify-between gap-4">
        {/* Zone 1: Brand wordmark */}
        <button
          type="button"
          onClick={() => onTabChange('shortlist')}
          className="flex items-center gap-2.5 text-left shrink-0 group focus:outline-none"
        >
          <div className="w-8 h-8 rounded-md bg-emerald-700 dark:bg-emerald-600 text-white flex items-center justify-center shrink-0">
            <Radar className="w-4 h-4" />
          </div>
          <div className="leading-tight">
            <div className="text-sm font-bold tracking-tight text-slate-900 dark:text-slate-50 whitespace-nowrap">
              CreditRisk<span className="text-emerald-700 dark:text-emerald-400">Radar</span>
            </div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400 hidden sm:block whitespace-nowrap">
              Remote Analytics · SAS / SQL / Py / Excel
            </div>
          </div>
        </button>

        {/* Zone 2: Clean flat navigation links */}
        <nav aria-label="Primary navigation" className="hidden md:flex items-center gap-1 h-full">
          {NAV_ITEMS.map((item) => {
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onTabChange(item.id)}
                className={`relative h-full px-3 text-sm font-medium transition-colors whitespace-nowrap shrink-0 flex items-center gap-1.5 ${
                  active
                    ? 'text-slate-950 dark:text-white'
                    : 'text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                }`}
              >
                <span>{item.label}</span>
                {item.id === 'shortlist' && (
                  <span className="font-mono tabular text-[11px] text-emerald-700 dark:text-emerald-400 font-semibold">
                    {qualifiedCount}
                  </span>
                )}
                {active && (
                  <span className="absolute bottom-0 left-3 right-3 h-0.5 bg-emerald-700 dark:bg-emerald-400" />
                )}
              </button>
            );
          })}
        </nav>

        {/* Zone 3: Theme toggle + Single Primary CTA */}
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={onToggleTheme}
            aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
            className="w-8 h-8 rounded-md border border-slate-200 dark:border-slate-800 flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-900 transition-colors shrink-0"
          >
            {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </button>
          <button
            type="button"
            onClick={onOpenScanModal}
            className="h-8 px-3.5 rounded-md bg-emerald-700 hover:bg-emerald-800 dark:bg-emerald-600 dark:hover:bg-emerald-500 text-white text-xs font-semibold flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isScanning ? 'animate-spin' : ''}`} />
            <span>{isScanning ? 'Scanning…' : 'Run Scan'}</span>
          </button>
        </div>
      </div>

      {/* Mobile tab strip */}
      <div className="md:hidden border-t border-slate-200 dark:border-slate-800 overflow-x-auto">
        <div className="flex items-center px-3 gap-1">
          {NAV_ITEMS.map((item) => {
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onTabChange(item.id)}
                className={`relative py-2.5 px-3 text-xs font-semibold whitespace-nowrap shrink-0 ${
                  active
                    ? 'text-emerald-700 dark:text-emerald-400'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                {item.label}
                {active && (
                  <span className="absolute bottom-0 left-2 right-2 h-0.5 bg-emerald-700 dark:bg-emerald-400" />
                )}
              </button>
            );
          })}
        </div>
      </div>
    </header>
  );
}

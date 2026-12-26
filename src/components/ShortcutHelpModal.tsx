import { useEffect, useRef } from 'react';
import { Keyboard, X } from 'lucide-react';

interface ShortcutHelpModalProps {
  open: boolean;
  onClose: () => void;
}

const SHORTCUTS: { section: string; items: { keys: string; desc: string }[] }[] = [
  {
    section: 'Global Navigation',
    items: [
      { keys: 'Ctrl / ⌘ + K', desc: 'Open Command Palette (jump to tabs, roles, presets, actions)' },
      { keys: '?', desc: 'Open this keyboard shortcuts guide' },
      { keys: 'Ctrl / ⌘ + Z', desc: 'Undo last status, skip, pin, or mute change' },
      { keys: 'Ctrl / ⌘ + Shift + Z', desc: 'Redo undone change' },
      { keys: '/', desc: 'Focus Shortlist search input' },
    ],
  },
  {
    section: 'Shortlist Table Triage',
    items: [
      { keys: 'j / ↓', desc: 'Move focus down to next role' },
      { keys: 'k / ↑', desc: 'Move focus up to previous role' },
      { keys: 'o / Enter', desc: 'Open Role Details drawer for focused row' },
      { keys: 's', desc: 'Mark focused role as Saved' },
      { keys: 'x', desc: 'Skip focused role (logs to Skipped Log + Undo toast)' },
      { keys: 'a', desc: 'Mark focused role as Applied' },
      { keys: 'p', desc: 'Pin / unpin focused role to top' },
    ],
  },
];

export function ShortcutHelpModal({ open, onClose }: ShortcutHelpModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);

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

  return (
    <dialog
      ref={dialogRef}
      data-testid="shortcut-help-modal"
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
        <div className="flex items-center gap-2">
          <Keyboard className="w-4 h-4 text-emerald-700 dark:text-emerald-400" />
          <h2 className="text-sm font-bold text-slate-950 dark:text-white">Keyboard Shortcuts</h2>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close shortcuts guide"
          className="p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
        >
          <X className="w-4 h-4" />
        </button>
      </div>
      <div className="p-5 space-y-4">
        {SHORTCUTS.map((group) => (
          <div key={group.section}>
            <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
              {group.section}
            </h3>
            <div className="divide-y divide-slate-100 dark:divide-slate-800 rounded-md border border-slate-200 dark:border-slate-800">
              {group.items.map((it) => (
                <div key={it.keys} className="px-3 py-2 flex items-center justify-between gap-4 text-xs">
                  <span className="text-slate-700 dark:text-slate-200">{it.desc}</span>
                  <kbd className="font-mono text-[10px] font-semibold px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200 border border-slate-200 dark:border-slate-700 whitespace-nowrap shrink-0">
                    {it.keys}
                  </kbd>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </dialog>
  );
}

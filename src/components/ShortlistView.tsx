import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownUp,
  Ban,
  Bookmark,
  Check,
  Columns3,
  Download,
  ExternalLink,
  HelpCircle,
  History,
  LayoutGrid,
  Pin,
  PinOff,
  Plus,
  RotateCcw,
  Search,
  SlidersHorizontal,
  StickyNote,
  Table,
  Trash2,
  X,
} from 'lucide-react';
import type {
  PriorityToolKey,
  ScanStatus,
  ScoredJobRecord,
  SiteConfig,
  VerticalId,
} from '../scanner/types';
import { evaluateLiveJob, resolveDirectApplyUrl } from '../scanner/scoring';
import {
  exportJobsToCsv,
  formatAgeHours,
  formatCountdown,
  formatUtcAndIst,
  loadShortlistFilters,
  safeExternalUrl,
  saveShortlistFilters,
  type DomainGroupFilter,
  type ShortlistFilterPrefs,
  type ShortlistSortKey,
  type SkippedJobEntry,
  type SourcePlatformFilter,
  type TrackingStatus,
} from '../utils/format';

import { HighlightText } from './HighlightText';
import { extractJdSignals } from '../utils/jdSignals';
import {
  SEARCH_SYNTAX_EXAMPLES,
  extractHighlightTerms,
  matchesParsedQuery,
  parseSearchQuery,
} from '../utils/searchQuery';
import {
  DEFAULT_ADVANCED_FACETS,
  STARTER_TAGS,
  isJobMuted,
  normalizeCompanyMuteKey,
  recordActivity,
  stableRoleKey,
  type AdvancedFacets,
  type ColumnKey,
  type SavedFilterPreset,
  type WorkspaceState,
} from '../utils/workspaceStore';

interface ShortlistViewProps {
  config: SiteConfig;
  status: ScanStatus;
  jobs: ScoredJobRecord[];
  tracking: Record<string, TrackingStatus>;
  skippedLog: SkippedJobEntry[];
  workspace: WorkspaceState;
  onUpdateWorkspace: (updater: (prev: WorkspaceState) => WorkspaceState) => void;
  onMuteCompany: (company: string) => void;
  onUnmuteCompany: (companyKey: string) => void;
  onTogglePin: (job: ScoredJobRecord) => void;
  pendingPreset?: { preset: SavedFilterPreset; nonce: number } | null;
  externalSearch?: { query: string; nonce: number } | null;
  onOpenShortcuts?: () => void;
  onTrackingChange: (jobId: string, nextStatus: TrackingStatus) => void;
  onBulkTrackingChange: (jobIds: string[], nextStatus: TrackingStatus) => void;
  onRestoreSkipped: (entry: SkippedJobEntry) => void;
  onClearSkippedLog: () => void;
  onSelectJob: (job: ScoredJobRecord) => void;
}

type WindowFilter = '24' | '30' | '72' | '168' | 'all';
type ToolFilter = 'all' | 'SAS' | 'SQL' | 'Python' | 'Excel' | 'Power BI' | 'AWS' | 'SAS+SQL';
type SortKey = ShortlistSortKey;

const PRIORITY_TOOLS: PriorityToolKey[] = ['SAS', 'SQL', 'Python', 'Excel', 'Power BI', 'AWS'];
const CREDIT_RISK_VERTICALS: Set<VerticalId> = new Set([
  'retail_consumer',
  'wholesale_corporate',
  'regulatory_ifrs9',
  'portfolio_strategy',
  'model_risk_validation',
]);
const ATS_PLATFORM_SET = new Set(['workday', 'oracle', 'greenhouse', 'lever', 'smartrecruiters', 'ashby']);

function matchesSourceFilter(platforms: string[], sourceFilter: SourcePlatformFilter): boolean {
  if (sourceFilter === 'all') return true;
  if (sourceFilter === 'linkedin') return platforms.includes('linkedin');
  if (sourceFilter === 'himalayas') return platforms.includes('himalayas');
  if (sourceFilter === 'workable') return platforms.includes('workable');
  if (sourceFilter === 'ats') return platforms.some((p) => ATS_PLATFORM_SET.has(p));
  return platforms.some((p) => p !== 'linkedin' && p !== 'himalayas' && p !== 'workable' && !ATS_PLATFORM_SET.has(p));
}

function matchesDomainGroup(verticals: VerticalId[], group: DomainGroupFilter): boolean {
  if (group === 'all') return true;
  if (group === 'credit_risk') return verticals.some((v) => CREDIT_RISK_VERTICALS.has(v));
  if (group === 'data_bi') return verticals.includes('data_bi_analytics');
  return verticals.includes('data_engineering');
}

export function ShortlistView({
  config,
  status,
  jobs,
  tracking,
  skippedLog,
  workspace,
  onUpdateWorkspace,
  onMuteCompany,
  onUnmuteCompany,
  onTogglePin,
  pendingPreset,
  externalSearch,
  onOpenShortcuts,
  onTrackingChange,
  onBulkTrackingChange,
  onRestoreSkipped,
  onClearSkippedLog,
  onSelectJob,
}: ShortlistViewProps) {
  const [initialFilters] = useState<ShortlistFilterPrefs>(() => loadShortlistFilters());
  const [windowFilter, setWindowFilter] = useState<WindowFilter>(initialFilters.windowFilter);
  const [verticalFilter, setVerticalFilter] = useState<VerticalId | 'all'>(initialFilters.verticalFilter);
  const [domainGroup, setDomainGroup] = useState<DomainGroupFilter>(initialFilters.domainGroup);
  const [sourceFilter, setSourceFilter] = useState<SourcePlatformFilter>(initialFilters.sourceFilter);
  const [toolFilter, setToolFilter] = useState<ToolFilter>(initialFilters.toolFilter);
  const [tierFilter, setTierFilter] = useState<string>(initialFilters.tierFilter);
  const [remoteScope, setRemoteScope] = useState<'all' | 'remote_india' | 'remote_global'>(initialFilters.remoteScope);
  const [searchQuery, setSearchQuery] = useState('');
  const [hideHandled, setHideHandled] = useState(initialFilters.hideHandled);
  const [hideReposts, setHideReposts] = useState(initialFilters.hideReposts);
  const [onlyNew, setOnlyNew] = useState(initialFilters.onlyNew);
  const [showExcluded, setShowExcluded] = useState(initialFilters.showExcluded);
  const [sortBy, setSortBy] = useState<SortKey>(initialFilters.sortBy);
  const [pageSize, setPageSize] = useState<50 | 100 | 'all'>(50);
  const [currentPage, setCurrentPage] = useState(1);
  const [topCountLimit, setTopCountLimit] = useState<10 | 25>(10);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [showTop10, setShowTop10] = useState(initialFilters.showTop10);
  const [showSkippedLog, setShowSkippedLog] = useState(false);
  const [advancedFacets, setAdvancedFacets] = useState<AdvancedFacets>(() => ({
    ...DEFAULT_ADVANCED_FACETS,
  }));
  const [showSyntaxHelp, setShowSyntaxHelp] = useState(false);
  const [showMoreFilters, setShowMoreFilters] = useState(false);
  const [showPresetsPanel, setShowPresetsPanel] = useState(false);
  const [presetNameInput, setPresetNameInput] = useState('');
  const [muteKeywordInput, setMuteKeywordInput] = useState('');
  const [showViewOptions, setShowViewOptions] = useState(false);
  const [focusedRowIdx, setFocusedRowIdx] = useState<number>(-1);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const viewPrefs = workspace.viewPrefs;

  // Persist shortlist filter preferences across refreshes and tab switches
  useEffect(() => {
    saveShortlistFilters({
      windowFilter,
      verticalFilter,
      domainGroup,
      sourceFilter,
      toolFilter,
      tierFilter,
      remoteScope,
      hideHandled,
      hideReposts,
      onlyNew,
      showExcluded,
      sortBy,
      showTop10,
    });
  }, [
    windowFilter,
    verticalFilter,
    domainGroup,
    sourceFilter,
    toolFilter,
    tierFilter,
    remoteScope,
    hideHandled,
    hideReposts,
    onlyNew,
    showExcluded,
    sortBy,
    showTop10,
  ]);

  const nowMs = Date.now();
  const verticalMap = useMemo(
    () => new Map(config.verticals.map((v) => [v.id, v])),
    [config.verticals]
  );

  // Evaluate live freshness decay for every job
  const evaluated = useMemo(() => {
    return jobs.map((job) => {
      const live = evaluateLiveJob(job, config.scoring, nowMs);
      return {
        job,
        ageHours: live.age_hours,
        liveFresh: live.live_fresh,
        liveTotal: live.live_total,
        liveBand: live.live_band,
        liveExcluded: live.live_excluded,
      };
    });
  }, [jobs, config.scoring, nowMs]);

  const qualifiedAll = useMemo(
    () => evaluated.filter((item) => !item.liveExcluded && !item.job.closed && item.job.score),
    [evaluated]
  );

  // Active qualified excludes skipped & applied roles so KPIs, vertical counts & Top-10 stay accurate
  const activeQualified = useMemo(
    () =>
      qualifiedAll.filter((item) => {
        const st = tracking[item.job.id] || 'new';
        return st !== 'skipped' && st !== 'applied';
      }),
    [qualifiedAll, tracking]
  );

  const verticalSummary = useMemo(() => {
    return config.verticals.map((v) => {
      const inVert = activeQualified.filter((e) => e.job.primary_vertical === v.id);
      const withSas = inVert.filter((e) => e.job.matched.priority_tools.includes('SAS')).length;
      const withSql = inVert.filter((e) => e.job.matched.priority_tools.includes('SQL')).length;
      return { vertical: v, count: inVert.length, withSas, withSql };
    });
  }, [config.verticals, activeQualified]);

  const toolSummary = useMemo(() => {
    const counts: Record<PriorityToolKey, number> = {
      SAS: 0,
      SQL: 0,
      Python: 0,
      Excel: 0,
      'Power BI': 0,
      AWS: 0,
    };
    for (const item of activeQualified) {
      for (const t of item.job.matched.priority_tools) {
        counts[t] += 1;
      }
    }
    return counts;
  }, [activeQualified]);

  const hiddenDoneCount = useMemo(() => {
    if (!hideHandled) return 0;
    const base = showExcluded ? evaluated : qualifiedAll;
    return base.filter((item) => {
      const st = tracking[item.job.id] || 'new';
      return st === 'applied' || st === 'skipped';
    }).length;
  }, [hideHandled, showExcluded, evaluated, qualifiedAll, tracking]);

  const parsedQuery = useMemo(() => parseSearchQuery(searchQuery), [searchQuery]);
  const highlightTerms = useMemo(() => extractHighlightTerms(parsedQuery), [parsedQuery]);

  const allTagsCatalog = useMemo(() => {
    const s = new Set<string>([...STARTER_TAGS, ...workspace.customTagCatalog]);
    for (const arr of Object.values(workspace.tags)) {
      for (const t of arr) s.add(t);
    }
    return Array.from(s).sort((a, b) => a.localeCompare(b));
  }, [workspace.customTagCatalog, workspace.tags]);

  const pinnedSet = useMemo(() => new Set(workspace.pinnedRoleKeys), [workspace.pinnedRoleKeys]);
  const watchlistSet = useMemo(
    () => new Set(workspace.watchlistEmployers.map((w) => w.toLowerCase())),
    [workspace.watchlistEmployers]
  );

  const mutedMatchCount = useMemo(() => {
    if (workspace.mutedCompanies.length === 0 && workspace.mutedKeywords.length === 0) return 0;
    const base = showExcluded ? evaluated : qualifiedAll;
    return base.filter((item) =>
      isJobMuted(item.job, workspace.mutedCompanies, workspace.mutedKeywords)
    ).length;
  }, [showExcluded, evaluated, qualifiedAll, workspace.mutedCompanies, workspace.mutedKeywords]);

  const filtered = useMemo(() => {
    return evaluated
      .filter((item) => {
        if (!showExcluded && (item.liveExcluded || item.job.closed)) return false;
        if (isJobMuted(item.job, workspace.mutedCompanies, workspace.mutedKeywords)) return false;
        if (hideReposts && item.job.reposted) return false;
        if (onlyNew && (item.ageHours === null || item.ageHours > 24 || item.job.reposted)) return false;
        if (windowFilter !== 'all') {
          const maxH = Number(windowFilter);
          if (item.ageHours === null || item.ageHours > maxH) return false;
        }
        if (verticalFilter !== 'all' && !item.job.verticals.includes(verticalFilter)) {
          return false;
        }
        if (!matchesDomainGroup(item.job.verticals, domainGroup)) {
          return false;
        }
        if (!matchesSourceFilter(item.job.platforms || [], sourceFilter)) {
          return false;
        }
        if (tierFilter !== 'all' && item.liveBand !== tierFilter) {
          return false;
        }
        if (remoteScope === 'remote_india' && item.job.remote_type !== 'remote_india') {
          return false;
        }
        if (remoteScope === 'remote_global' && item.job.remote_type !== 'remote_global') {
          return false;
        }
        if (toolFilter === 'SAS+SQL') {
          const pt = item.job.matched.priority_tools;
          if (!pt.includes('SAS') || !pt.includes('SQL')) return false;
        } else if (toolFilter !== 'all') {
          if (!item.job.matched.priority_tools.includes(toolFilter)) return false;
        }
        const st = tracking[item.job.id] || 'new';
        if (advancedFacets.trackingStatus !== 'all') {
          if (st !== advancedFacets.trackingStatus) return false;
        } else if (hideHandled) {
          if (st === 'applied' || st === 'skipped') return false;
        }
        if (advancedFacets.minScore > 0 && item.liveTotal < advancedFacets.minScore) {
          return false;
        }
        if (
          advancedFacets.minTools > 0 &&
          item.job.matched.priority_tools.length < advancedFacets.minTools
        ) {
          return false;
        }
        if (advancedFacets.multiCityOnly && (item.job.cities?.length ?? 0) <= 1) {
          return false;
        }
        const rk = stableRoleKey(item.job);
        const roleTags = workspace.tags[rk] || workspace.tags[item.job.id] || [];
        if (advancedFacets.pinnedOnly && !pinnedSet.has(rk)) {
          return false;
        }
        if (advancedFacets.watchlistOnly) {
          const empId = (item.job.employer_id || '').toLowerCase();
          const compKey = normalizeCompanyMuteKey(item.job.company);
          if (!watchlistSet.has(empId) && !watchlistSet.has(compKey)) return false;
        }
        if (advancedFacets.tagFilter !== 'all' && !roleTags.includes(advancedFacets.tagFilter)) {
          return false;
        }
        if (advancedFacets.hasComp) {
          if (!extractJdSignals(item.job).compensation) return false;
        }
        if (!parsedQuery.isEmpty) {
          const roleNote = workspace.notes[rk]?.text || workspace.notes[item.job.id]?.text || '';
          if (!matchesParsedQuery(item, parsedQuery, { tags: roleTags, note: roleNote })) {
            return false;
          }
        }
        return true;
      })
      .sort((a, b) => {
        if (Boolean(a.liveExcluded) !== Boolean(b.liveExcluded)) {
          return a.liveExcluded ? 1 : -1;
        }
        if (viewPrefs.pinToTop && pinnedSet.size > 0) {
          const ap = pinnedSet.has(stableRoleKey(a.job));
          const bp = pinnedSet.has(stableRoleKey(b.job));
          if (ap !== bp) return ap ? -1 : 1;
        }
        if (sortBy === 'age') {
          return (a.ageHours ?? 9999) - (b.ageHours ?? 9999) || b.liveTotal - a.liveTotal;
        }
        if (sortBy === 'best_fresh') {
          const aRank = a.liveTotal + Math.max(0, 24 - (a.ageHours ?? 168) / 7);
          const bRank = b.liveTotal + Math.max(0, 24 - (b.ageHours ?? 168) / 7);
          return bRank - aRank || (a.ageHours ?? 9999) - (b.ageHours ?? 9999);
        }
        if (sortBy === 'tools') {
          return (b.job.score?.tools ?? 0) - (a.job.score?.tools ?? 0) || b.liveTotal - a.liveTotal;
        }
        if (sortBy === 'applicants') {
          return (a.job.applicants_n ?? 99999) - (b.job.applicants_n ?? 99999) || b.liveTotal - a.liveTotal;
        }
        if (sortBy === 'employer_tier') {
          return (b.job.score?.employer ?? 0) - (a.job.score?.employer ?? 0) || b.liveTotal - a.liveTotal;
        }
        if (sortBy === 'company') {
          return a.job.company.localeCompare(b.job.company);
        }
        return b.liveTotal - a.liveTotal || (a.ageHours ?? 9999) - (b.ageHours ?? 9999);
      });
  }, [
    evaluated,
    showExcluded,
    workspace.mutedCompanies,
    workspace.mutedKeywords,
    workspace.tags,
    workspace.notes,
    pinnedSet,
    watchlistSet,
    advancedFacets,
    hideReposts,
    onlyNew,
    windowFilter,
    verticalFilter,
    domainGroup,
    sourceFilter,
    tierFilter,
    remoteScope,
    toolFilter,
    hideHandled,
    tracking,
    parsedQuery,
    sortBy,
    viewPrefs.pinToTop,
  ]);

  const top10Result = useMemo(() => {
    const base = [...activeQualified]
      .filter((item) => (hideReposts ? !item.job.reposted : true))
      .filter((item) => (onlyNew ? item.ageHours !== null && item.ageHours <= 24 && !item.job.reposted : true))
      .filter((item) => (remoteScope === 'all' ? true : item.job.remote_type === remoteScope))
      .filter((item) => (verticalFilter === 'all' ? true : item.job.verticals.includes(verticalFilter)))
      .filter((item) => matchesDomainGroup(item.job.verticals, domainGroup))
      .filter((item) => matchesSourceFilter(item.job.platforms || [], sourceFilter))
      .sort((a, b) => {
        const repostDiff = Number(Boolean(a.job.reposted)) - Number(Boolean(b.job.reposted));
        if (repostDiff !== 0) return repostDiff;
        return b.liveTotal - a.liveTotal || (a.ageHours ?? 999) - (b.ageHours ?? 999);
      });

    const dedupByRoleKey = (list: typeof base) => {
      const seen = new Set<string>();
      const out: typeof base = [];
      for (const item of list) {
        const rk = item.job.role_key || `${item.job.company.toLowerCase()}|${item.job.title.toLowerCase()}`;
        if (seen.has(rk)) continue;
        seen.add(rk);
        out.push(item);
        if (out.length >= topCountLimit) break;
      }
      return out;
    };

    const maxH = onlyNew ? 24 : windowFilter === 'all' ? 168 : Number(windowFilter);
    const candidates = onlyNew ? [24] : Array.from(new Set([maxH, 72, 168].filter((h) => h >= maxH)));
    for (const h of candidates) {
      const withinWindow = base.filter((item) => item.ageHours !== null && item.ageHours <= h);
      if (withinWindow.length > 0) {
        return { items: dedupByRoleKey(withinWindow), effectiveHours: h };
      }
    }
    return { items: [] as typeof base, effectiveHours: maxH };
  }, [activeQualified, hideReposts, onlyNew, remoteScope, verticalFilter, domainGroup, sourceFilter, windowFilter, topCountLimit]);
  const top10 = top10Result.items;
  const top10Hours = top10Result.effectiveHours;

  useEffect(() => {
    setCurrentPage(1);
  }, [
    windowFilter,
    verticalFilter,
    domainGroup,
    sourceFilter,
    toolFilter,
    tierFilter,
    remoteScope,
    searchQuery,
    hideHandled,
    hideReposts,
    onlyNew,
    showExcluded,
    sortBy,
    pageSize,
  ]);

  const totalPages = pageSize === 'all' ? 1 : Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(currentPage, totalPages);
  const startIdx = filtered.length === 0 ? 0 : pageSize === 'all' ? 1 : (safePage - 1) * pageSize + 1;
  const endIdx = filtered.length === 0 ? 0 : pageSize === 'all' ? filtered.length : Math.min(filtered.length, safePage * pageSize);
  const visibleRows = pageSize === 'all' ? filtered : filtered.slice(startIdx - 1, endIdx);
  const allVisibleSelected =
    visibleRows.length > 0 && visibleRows.every((r) => selectedIds.has(r.job.id));

  const toggleOne = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAllVisible = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        for (const r of visibleRows) next.delete(r.job.id);
      } else {
        for (const r of visibleRows) next.add(r.job.id);
      }
      return next;
    });
  };

  const selectAllMatching = () => {
    setSelectedIds(new Set(filtered.map((r) => r.job.id)));
  };

  const applyBulk = (nextStatus: TrackingStatus) => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    onBulkTrackingChange(ids, nextStatus);
    setSelectedIds(new Set());
  };

  // Clear filters ALWAYS preserves hideHandled: true (and hideReposts / default remoteScope)
  // so skipped/applied roles never reappear when clearing search/filters.
  const resetFilters = () => {
    setWindowFilter('168');
    setVerticalFilter('all');
    setDomainGroup('all');
    setSourceFilter('all');
    setToolFilter('all');
    setTierFilter('all');
    setRemoteScope('all');
    setSearchQuery('');
    setHideHandled(true);
    setHideReposts(true);
    setOnlyNew(false);
    setShowExcluded(false);
    setAdvancedFacets({ ...DEFAULT_ADVANCED_FACETS });
  };

  const activeAdvancedCount =
    (advancedFacets.minScore > 0 ? 1 : 0) +
    (advancedFacets.minTools > 0 ? 1 : 0) +
    (advancedFacets.trackingStatus !== 'all' ? 1 : 0) +
    (advancedFacets.hasComp ? 1 : 0) +
    (advancedFacets.multiCityOnly ? 1 : 0) +
    (advancedFacets.pinnedOnly ? 1 : 0) +
    (advancedFacets.watchlistOnly ? 1 : 0) +
    (advancedFacets.tagFilter !== 'all' ? 1 : 0);

  const handleSavePreset = () => {
    const name = presetNameInput.trim();
    if (!name) return;
    const preset: SavedFilterPreset = {
      id: `preset-${Date.now()}`,
      name: name.slice(0, 60),
      filters: {
        windowFilter,
        verticalFilter,
        domainGroup,
        sourceFilter,
        toolFilter,
        tierFilter,
        remoteScope,
        hideHandled,
        hideReposts,
        onlyNew,
        showExcluded,
        sortBy,
        showTop10,
      },
      searchQuery,
      advancedFacets: { ...advancedFacets },
      createdAt: new Date().toISOString(),
    };
    onUpdateWorkspace((prev) =>
      recordActivity(
        { ...prev, presets: [preset, ...prev.presets.filter((p) => p.name.toLowerCase() !== name.toLowerCase())].slice(0, 40) },
        'preset',
        `Saved filter preset: ${preset.name}`
      )
    );
    setPresetNameInput('');
  };

  const handleApplyPreset = (preset: SavedFilterPreset) => {
    const f = preset.filters;
    setWindowFilter(f.windowFilter || '168');
    setVerticalFilter(f.verticalFilter || 'all');
    setDomainGroup(f.domainGroup || 'all');
    setSourceFilter(f.sourceFilter || 'all');
    setToolFilter(f.toolFilter || 'all');
    setTierFilter(f.tierFilter || 'all');
    setRemoteScope(f.remoteScope || 'all');
    setHideHandled(f.hideHandled ?? true);
    setHideReposts(f.hideReposts ?? true);
    setOnlyNew(f.onlyNew ?? false);
    setShowExcluded(f.showExcluded ?? false);
    setSortBy(f.sortBy || 'age');
    setSearchQuery(preset.searchQuery || '');
    setAdvancedFacets({ ...DEFAULT_ADVANCED_FACETS, ...(preset.advancedFacets || {}) });
    setShowPresetsPanel(false);
  };

  useEffect(() => {
    if (pendingPreset?.preset) {
      handleApplyPreset(pendingPreset.preset);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingPreset?.nonce]);

  useEffect(() => {
    if (externalSearch) {
      setSearchQuery(externalSearch.query);
    }
  }, [externalSearch]);

  // Keyboard-first table triage (j/k/o/Enter/s/x/a/p//)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (document.querySelector('dialog[open]')) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase() || '';
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable) {
        return;
      }
      const key = e.key;
      if (key === '/') {
        e.preventDefault();
        searchInputRef.current?.focus();
        return;
      }
      if (visibleRows.length === 0) return;
      if (key === 'j' || key === 'ArrowDown') {
        e.preventDefault();
        setFocusedRowIdx((i) => Math.min(visibleRows.length - 1, i + 1));
      } else if (key === 'k' || key === 'ArrowUp') {
        e.preventDefault();
        setFocusedRowIdx((i) => Math.max(0, i <= 0 ? 0 : i - 1));
      } else if (focusedRowIdx >= 0 && focusedRowIdx < visibleRows.length) {
        const active = visibleRows[focusedRowIdx];
        if (!active) return;
        if (key === 'o' || key === 'Enter') {
          e.preventDefault();
          onSelectJob(active.job);
        } else if (key === 's') {
          e.preventDefault();
          onTrackingChange(active.job.id, 'saved');
        } else if (key === 'x') {
          e.preventDefault();
          onTrackingChange(active.job.id, 'skipped');
        } else if (key === 'a') {
          e.preventDefault();
          onTrackingChange(active.job.id, 'applied');
        } else if (key === 'p') {
          e.preventDefault();
          onTogglePin(active.job);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [visibleRows, focusedRowIdx, onSelectJob, onTrackingChange, onTogglePin]);

  const setViewPref = (patch: Partial<typeof viewPrefs>) => {
    onUpdateWorkspace((prev) => ({
      ...prev,
      viewPrefs: { ...prev.viewPrefs, ...patch },
    }));
  };

  const toggleColumn = (col: ColumnKey) => {
    onUpdateWorkspace((prev) => ({
      ...prev,
      viewPrefs: {
        ...prev.viewPrefs,
        columns: { ...prev.viewPrefs.columns, [col]: !prev.viewPrefs.columns[col] },
      },
    }));
  };

  const handleDeletePreset = (id: string) => {
    onUpdateWorkspace((prev) => ({
      ...prev,
      presets: prev.presets.filter((p) => p.id !== id),
    }));
  };

  const handleAddMuteKeyword = () => {
    const kw = muteKeywordInput.trim();
    if (!kw) return;
    onUpdateWorkspace((prev) => {
      if (prev.mutedKeywords.some((k) => k.toLowerCase() === kw.toLowerCase())) return prev;
      return recordActivity(
        { ...prev, mutedKeywords: [...prev.mutedKeywords, kw] },
        'mute',
        `Muted keyword: ${kw}`
      );
    });
    setMuteKeywordInput('');
  };

  const handleRemoveMuteKeyword = (kw: string) => {
    onUpdateWorkspace((prev) => ({
      ...prev,
      mutedKeywords: prev.mutedKeywords.filter((k) => k !== kw),
    }));
  };

  const hasActiveFilters =
    windowFilter !== '168' ||
    verticalFilter !== 'all' ||
    domainGroup !== 'all' ||
    sourceFilter !== 'all' ||
    toolFilter !== 'all' ||
    tierFilter !== 'all' ||
    remoteScope !== 'all' ||
    searchQuery.trim() !== '' ||
    onlyNew ||
    !hideReposts ||
    !hideHandled ||
    showExcluded ||
    activeAdvancedCount > 0;

  const q30Count = activeQualified.filter((e) => e.ageHours !== null && e.ageHours <= 30).length;
  const q72Count = activeQualified.filter((e) => e.ageHours !== null && e.ageHours <= 72).length;
  const tier1Count = activeQualified.filter((e) => e.liveBand === 'Tier 1').length;

  return (
    <div className="space-y-6">
      {/* KPI Strip — Single-elevation bordered ledger */}
      <section
        aria-label="Key metrics"
        className="grid grid-cols-2 lg:grid-cols-4 border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-lg divide-y lg:divide-y-0 lg:divide-x divide-slate-200 dark:divide-slate-800"
      >
        <div className="p-4">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
            Qualified Remote Roles
          </div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="font-mono tabular text-2xl font-bold text-slate-950 dark:text-white">
              {activeQualified.length}
            </span>
            <span className="text-xs text-emerald-700 dark:text-emerald-400 font-mono tabular font-medium">
              {q30Count} in 30h · {q72Count} in 72h
            </span>
          </div>
          <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
            {status.funnel.excluded_non_remote} onsite/hybrid excluded by Remote-Only gate
          </div>
        </div>

        <div className="p-4">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
            Tier 1 Apply-First
          </div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="font-mono tabular text-2xl font-bold text-emerald-700 dark:text-emerald-400">
              {tier1Count}
            </span>
            <span className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular">
              score 85–100
            </span>
          </div>
          <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
            High SAS/SQL priority + verified remote credit analytics
          </div>
        </div>

        <div className="p-4">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
            JD Tool Priority Hits
          </div>
          <div className="mt-1.5 grid grid-cols-3 sm:grid-cols-6 gap-1 font-mono tabular text-xs">
            {PRIORITY_TOOLS.map((tool, i) => (
              <div key={tool}>
                <div className="text-[10px] text-slate-400 truncate">P{i + 1} {tool}</div>
                <div className="font-bold text-slate-900 dark:text-white text-sm">{toolSummary[tool]}</div>
              </div>
            ))}
          </div>
        </div>

        <div className="p-4">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
            6-Hour Auto Schedule
          </div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="font-mono tabular text-lg font-bold text-slate-950 dark:text-white">
              {status.auto_schedule_enabled ? formatCountdown(status.next_auto_run, nowMs) : 'Paused'}
            </span>
            <span className="text-xs font-mono text-slate-500 dark:text-slate-400">
              {config.search.schedule.cron_utc}
            </span>
          </div>
          <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
            Runs every 6h (00:00, 06:00, 12:00 &amp; 18:00 IST) · LinkedIn f_WT=2
          </div>
        </div>
      </section>

      {/* Credit Risk, Analytics & Data Engineering Verticals Strip */}
      <section aria-label="Target Verticals">
        <div className="flex items-center justify-between mb-2">
          <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
            Credit Risk, Analytics &amp; Data Engineering Verticals
          </h2>
          {verticalFilter !== 'all' && (
            <button
              type="button"
              onClick={() => setVerticalFilter('all')}
              className="text-xs font-medium text-emerald-700 dark:text-emerald-400 hover:underline"
            >
              Show all {config.verticals.length} verticals
            </button>
          )}
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-7 gap-2">
          {verticalSummary.map(({ vertical, count, withSas, withSql }) => {
            const active = verticalFilter === vertical.id;
            return (
              <button
                key={vertical.id}
                type="button"
                onClick={() => setVerticalFilter(active ? 'all' : vertical.id)}
                className={`text-left p-3 rounded-lg border transition-colors ${
                  active
                    ? 'border-emerald-600 dark:border-emerald-500 bg-emerald-50/60 dark:bg-emerald-950/30'
                    : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:border-slate-300 dark:hover:border-slate-700'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold text-slate-900 dark:text-white truncate">
                    {vertical.shortName}
                  </span>
                  <span className="font-mono tabular text-sm font-bold text-emerald-700 dark:text-emerald-400">
                    {count}
                  </span>
                </div>
                <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular">
                  SAS {withSas} · SQL {withSql}
                </div>
                <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 truncate">
                  {vertical.keyFocus.slice(0, 2).join(' · ')}
                </div>
              </button>
            );
          })}
        </div>
      </section>

      {/* Top 10 Ranked Action List */}
      <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-lg overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-bold text-slate-950 dark:text-white">
              Top {top10.length} Fresh Remote Roles (≤{top10Hours >= 168 ? '7d' : `${top10Hours}h`})
              {verticalFilter !== 'all' && ` · ${verticalMap.get(verticalFilter)?.shortName}`}
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Freshness-capped (≤7d) · Credit Risk, Analytics &amp; Data Engineering (8+ yrs) · SAS &gt; SQL &gt; Python &gt; Excel &ge; Power BI &gt; AWS
            </p>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            <div className="inline-flex rounded border border-slate-200 dark:border-slate-700 overflow-hidden text-[11px] font-semibold">
              {([10, 25] as const).map((n) => (
                <button
                  key={n}
                  type="button"
                  onClick={() => setTopCountLimit(n)}
                  className={`px-2 py-0.5 transition-colors ${
                    topCountLimit === n
                      ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950'
                      : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                  }`}
                >
                  Top {n}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => setShowTop10((v) => !v)}
              className="text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-slate-950 dark:hover:text-white shrink-0"
            >
              {showTop10 ? 'Collapse' : 'Expand'}
            </button>
          </div>
        </div>

        {showTop10 && (
          <div className="divide-y divide-slate-100 dark:divide-slate-800/80">
            {top10.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-500 dark:text-slate-400">
                No qualified remote roles match this vertical filter yet.
              </div>
            ) : (
              top10.map((item, idx) => {
                const { job, liveTotal, liveBand, ageHours } = item;
                const href = safeExternalUrl(resolveDirectApplyUrl(job));
                const st = tracking[job.id] || 'new';
                return (
                  <div
                    key={job.id}
                    className="px-4 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                  >
                    <div className="flex items-start gap-3 min-w-0">
                      <span className="font-mono tabular text-xs text-slate-400 w-5 pt-0.5 shrink-0">
                        {String(idx + 1).padStart(2, '0')}
                      </span>
                      <span
                        className={`font-mono tabular text-sm font-bold w-8 pt-0.5 shrink-0 ${
                          liveBand === 'Tier 1'
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : liveBand === 'Tier 2'
                              ? 'text-sky-700 dark:text-sky-400'
                              : 'text-amber-700 dark:text-amber-400'
                        }`}
                      >
                        {liveTotal}
                      </span>
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <button
                            type="button"
                            onClick={() => onSelectJob(job)}
                            className="text-left text-sm font-semibold text-slate-900 dark:text-slate-100 hover:text-emerald-700 dark:hover:text-emerald-400 truncate block max-w-full"
                          >
                            {job.title}
                          </button>
                          {ageHours !== null && ageHours <= 24 && !job.reposted && (
                            <span className="shrink-0 px-1.5 py-0.5 rounded bg-emerald-100 dark:bg-emerald-950/70 text-emerald-800 dark:text-emerald-300 text-[10px] font-bold uppercase">
                              New
                            </span>
                          )}
                          {job.reposted && (
                            <span
                              title={
                                job.original_posted_at
                                  ? `Originally posted: ${formatUtcAndIst(job.original_posted_at)}`
                                  : 'Detected repost'
                              }
                              className="shrink-0 px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-950/70 text-amber-800 dark:text-amber-300 text-[10px] font-bold uppercase"
                            >
                              Repost
                            </span>
                          )}
                        </div>
                        <div className="text-xs text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          <span className="font-medium text-slate-700 dark:text-slate-300">{job.company}</span>
                          <span>·</span>
                          <span>{verticalMap.get(job.primary_vertical)?.shortName}</span>
                          <span>·</span>
                          <span className="text-emerald-700 dark:text-emerald-400">{job.remote_label}</span>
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
                          {st !== 'new' && (
                            <>
                              <span>·</span>
                              <span className="uppercase text-[10px] font-bold text-slate-600 dark:text-slate-300">
                                {st}
                              </span>
                            </>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center justify-between sm:justify-end gap-4 pl-8 sm:pl-0 shrink-0">
                      <div className="flex items-center gap-2 font-mono text-[11px]">
                        {PRIORITY_TOOLS.map((tool) => {
                          const hit = job.matched.priority_tools.includes(tool);
                          return (
                            <span
                              key={tool}
                              className={
                                hit
                                  ? 'font-bold text-slate-900 dark:text-white underline decoration-emerald-600 decoration-2 underline-offset-4'
                                  : 'text-slate-300 dark:text-slate-700'
                              }
                            >
                              {tool}
                            </span>
                          );
                        })}
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          data-testid="top10-skip-btn"
                          onClick={() => onTrackingChange(job.id, st === 'skipped' ? 'new' : 'skipped')}
                          title={st === 'skipped' ? 'Restore job' : 'Skip job and save to Skipped Log'}
                          className="inline-flex items-center gap-1 text-xs font-medium text-slate-500 dark:text-slate-400 hover:text-rose-600 dark:hover:text-rose-400"
                        >
                          <Ban className="w-3 h-3" />
                          <span>{st === 'skipped' ? 'Undo' : 'Skip'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => onSelectJob(job)}
                          className="text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-slate-950 dark:hover:text-white"
                        >
                          Inspect
                        </button>
                        {href && (
                          <a
                            href={href}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700 dark:text-emerald-400 hover:underline"
                          >
                            Apply
                            <ExternalLink className="w-3 h-3" />
                          </a>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}
      </section>

      {/* Filter Bar + Full Data Grid */}
      <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-lg overflow-hidden">
        {/* Controls */}
        <div className="p-4 border-b border-slate-200 dark:border-slate-800 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              {/* Time Window Segmented Controls */}
              <div className="inline-flex rounded-md border border-slate-200 dark:border-slate-700 overflow-hidden">
                {(
                  [
                    ['24', '24h'],
                    ['30', '30h'],
                    ['72', '72h'],
                    ['168', '7d'],
                  ] as const
                ).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    onClick={() => setWindowFilter(val)}
                    className={`h-8 px-2.5 text-xs font-semibold transition-colors ${
                      windowFilter === val
                        ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950'
                        : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {/* Tool Priority Segmented Filter */}
              <div className="inline-flex rounded-md border border-slate-200 dark:border-slate-700 overflow-hidden">
                {(
                  [
                    ['all', 'Any Tool'],
                    ['SAS', 'P1: SAS'],
                    ['SQL', 'P2: SQL'],
                    ['Python', 'P3: Python'],
                    ['Excel', 'P4: Excel'],
                    ['Power BI', 'P5: Power BI'],
                    ['AWS', 'P6: AWS'],
                    ['SAS+SQL', 'SAS + SQL'],
                  ] as const
                ).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    onClick={() => setToolFilter(val)}
                    className={`h-8 px-2.5 text-xs font-semibold transition-colors whitespace-nowrap ${
                      toolFilter === val
                        ? 'bg-emerald-700 text-white dark:bg-emerald-600'
                        : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="presets-btn"
                onClick={() => {
                  setShowPresetsPanel((v) => !v);
                  setShowMoreFilters(false);
                  setShowSyntaxHelp(false);
                }}
                className={`h-8 px-3 rounded-md border text-xs font-semibold inline-flex items-center gap-1.5 transition-colors ${
                  showPresetsPanel
                    ? 'border-emerald-700 bg-emerald-700 text-white'
                    : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
                }`}
              >
                <Bookmark className="w-3.5 h-3.5" />
                <span>Presets{workspace.presets.length > 0 ? ` (${workspace.presets.length})` : ''}</span>
              </button>
              <button
                type="button"
                data-testid="more-filters-btn"
                onClick={() => {
                  setShowMoreFilters((v) => !v);
                  setShowPresetsPanel(false);
                  setShowSyntaxHelp(false);
                }}
                className={`h-8 px-3 rounded-md border text-xs font-semibold inline-flex items-center gap-1.5 transition-colors ${
                  showMoreFilters || activeAdvancedCount > 0 || workspace.mutedCompanies.length > 0 || workspace.mutedKeywords.length > 0
                    ? 'border-emerald-600 text-emerald-700 dark:text-emerald-400 bg-emerald-50/70 dark:bg-emerald-950/40'
                    : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
                }`}
              >
                <SlidersHorizontal className="w-3.5 h-3.5" />
                <span>More Filters{activeAdvancedCount > 0 ? ` (${activeAdvancedCount})` : ''}</span>
              </button>
              <button
                type="button"
                data-testid="view-options-btn"
                onClick={() => {
                  setShowViewOptions((v) => !v);
                  setShowPresetsPanel(false);
                  setShowMoreFilters(false);
                  setShowSyntaxHelp(false);
                }}
                className={`h-8 px-2.5 rounded-md border text-xs font-semibold inline-flex items-center gap-1.5 transition-colors ${
                  showViewOptions
                    ? 'border-slate-900 bg-slate-900 text-white dark:border-slate-100 dark:bg-slate-100 dark:text-slate-950'
                    : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
                }`}
              >
                <Columns3 className="w-3.5 h-3.5" />
                <span>View</span>
              </button>
              <button
                type="button"
                onClick={() => setShowSkippedLog((v) => !v)}
                className={`h-8 px-3 rounded-md border text-xs font-semibold inline-flex items-center gap-1.5 transition-colors ${
                  showSkippedLog
                    ? 'border-slate-900 bg-slate-900 text-white dark:border-slate-100 dark:bg-slate-100 dark:text-slate-950'
                    : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
                }`}
              >
                <History className="w-3.5 h-3.5" />
                <span>Skipped Log ({skippedLog.length})</span>
              </button>
              <button
                type="button"
                onClick={() => exportJobsToCsv(filtered, config.verticals, tracking)}
                className="h-8 px-3 rounded-md border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 inline-flex items-center gap-1.5"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Export CSV</span>
              </button>
            </div>
          </div>

          {/* Row 2 of filters */}
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="relative flex-1 min-w-[200px]">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                ref={searchInputRef}
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder='Search, OR, -exclude, company:FICO, score:>=85…'
                aria-label="Search roles"
                className="w-full h-8 pl-8 pr-8 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:border-emerald-600"
              />
              <button
                type="button"
                data-testid="search-syntax-btn"
                onClick={() => {
                  setShowSyntaxHelp((v) => !v);
                  setShowMoreFilters(false);
                  setShowPresetsPanel(false);
                }}
                aria-label="Search syntax help"
                title="Boolean, field & regex search syntax"
                className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-emerald-700 dark:hover:text-emerald-400"
              >
                <HelpCircle className="w-3.5 h-3.5" />
              </button>
              {parsedQuery.invalidRegex && (
                <div className="text-[10px] text-rose-600 dark:text-rose-400 mt-0.5">
                  Invalid regex ignored: {parsedQuery.invalidRegex}
                </div>
              )}
            </div>

            {/* Domain Group Quick Filter Chips */}
            <div className="inline-flex rounded-md border border-slate-200 dark:border-slate-700 overflow-hidden">
              {(
                [
                  ['all', 'All Domains'],
                  ['credit_risk', 'Credit Risk (5)'],
                  ['data_bi', 'Data & BI'],
                  ['data_eng', 'Data Eng'],
                ] as const
              ).map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  onClick={() => setDomainGroup(val)}
                  className={`h-8 px-2.5 text-xs font-semibold transition-colors whitespace-nowrap ${
                    domainGroup === val
                      ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950'
                      : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            <select
              aria-label="Filter by source"
              value={sourceFilter}
              onChange={(e) => setSourceFilter(e.target.value as SourcePlatformFilter)}
              className="h-8 px-2.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs text-slate-700 dark:text-slate-200"
            >
              <option value="all">All Sources</option>
              <option value="linkedin">LinkedIn Remote</option>
              <option value="himalayas">Himalayas</option>
              <option value="workable">Workable Remote</option>
              <option value="ats">Direct ATS Feeds</option>
              <option value="boards">Other Remote Boards</option>
            </select>

            <select
              aria-label="Filter by vertical"
              value={verticalFilter}
              onChange={(e) => setVerticalFilter(e.target.value as VerticalId | 'all')}
              className="h-8 px-2.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs text-slate-700 dark:text-slate-200"
            >
              <option value="all">All {config.verticals.length} Verticals</option>
              {config.verticals.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name}
                </option>
              ))}
            </select>

            <select
              aria-label="Filter by tier"
              value={tierFilter}
              onChange={(e) => setTierFilter(e.target.value)}
              className="h-8 px-2.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs text-slate-700 dark:text-slate-200"
            >
              <option value="all">All Tiers</option>
              <option value="Tier 1">Tier 1 (85–100)</option>
              <option value="Tier 2">Tier 2 (70–84)</option>
              <option value="Tier 3">Tier 3 (55–69)</option>
            </select>

            <select
              aria-label="Filter by remote scope"
              value={remoteScope}
              onChange={(e) => setRemoteScope(e.target.value as 'all' | 'remote_india' | 'remote_global')}
              className="h-8 px-2.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs text-slate-700 dark:text-slate-200"
            >
              <option value="all">All Eligible (India + Global)</option>
              <option value="remote_india">Remote · India</option>
              <option value="remote_global">Remote · Worldwide / Anywhere</option>
            </select>

            <div className="inline-flex items-center gap-1.5">
              <ArrowDownUp className="w-3.5 h-3.5 text-slate-400" />
              <select
                aria-label="Sort roles"
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as SortKey)}
                className="h-8 px-2.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs text-slate-700 dark:text-slate-200"
              >
                <option value="age">Sort: Posted ↓ (Newest)</option>
                <option value="best_fresh">Sort: Best Fresh Match (Score + Recency)</option>
                <option value="score">Sort: Composite Score ↓</option>
                <option value="tools">Sort: Tool Priority Points ↓</option>
                <option value="applicants">Sort: Fewest Applicants ↑</option>
                <option value="employer_tier">Sort: Employer Tier ↓</option>
                <option value="company">Sort: Employer A–Z</option>
              </select>
            </div>
          </div>

          {/* Toggle checkboxes */}
          <div className="flex flex-wrap items-center justify-between gap-3 pt-1 text-xs text-slate-600 dark:text-slate-300">
            <div className="flex flex-wrap items-center gap-4">
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={hideHandled}
                  onChange={(e) => setHideHandled(e.target.checked)}
                  className="rounded border-slate-300 text-emerald-700 focus:ring-emerald-600"
                />
                <span>Hide applied &amp; skipped</span>
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={hideReposts}
                  onChange={(e) => setHideReposts(e.target.checked)}
                  className="rounded border-slate-300 text-emerald-700 focus:ring-emerald-600"
                />
                <span>Hide reposts</span>
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={onlyNew}
                  onChange={(e) => setOnlyNew(e.target.checked)}
                  className="rounded border-slate-300 text-emerald-700 focus:ring-emerald-600"
                />
                <span>New in 24h</span>
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={showExcluded}
                  onChange={(e) => setShowExcluded(e.target.checked)}
                  className="rounded border-slate-300 text-emerald-700 focus:ring-emerald-600"
                />
                <span>Show filtered out (incl. non-remote)</span>
              </label>
            </div>

            <div className="flex items-center gap-3">
              <span data-testid="row-count-summary" className="font-mono tabular text-slate-500 dark:text-slate-400">
                Showing {filtered.length === 0 ? '0 of 0' : `${startIdx}–${endIdx} of ${filtered.length}`} matching
                {hideHandled && hiddenDoneCount > 0 && (
                  <span data-testid="hidden-done-count" className="ml-1.5 text-slate-400">
                    · {hiddenDoneCount} applied/skipped hidden
                  </span>
                )}
                {mutedMatchCount > 0 && (
                  <span data-testid="muted-hidden-count" className="ml-1.5 text-amber-600 dark:text-amber-400">
                    · {mutedMatchCount} muted
                  </span>
                )}
              </span>
              {hasActiveFilters && (
                <button
                  type="button"
                  onClick={resetFilters}
                  className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400 font-semibold hover:underline"
                >
                  <X className="w-3 h-3" />
                  Clear filters
                </button>
              )}
            </div>
          </div>

          {/* Search Syntax Help Popover */}
          {showSyntaxHelp && (
            <div
              data-testid="search-syntax-panel"
              className="mt-2 p-3 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950/70 text-xs"
            >
              <div className="flex items-center justify-between mb-2">
                <span className="font-bold text-slate-800 dark:text-slate-100">
                  Boolean, Field &amp; Regex Search Syntax
                </span>
                <button
                  type="button"
                  onClick={() => setShowSyntaxHelp(false)}
                  className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                {SEARCH_SYNTAX_EXAMPLES.map((ex) => (
                  <button
                    key={ex.syntax}
                    type="button"
                    onClick={() => {
                      setSearchQuery(ex.syntax);
                      setShowSyntaxHelp(false);
                    }}
                    className="text-left p-2 rounded border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:border-emerald-500 transition-colors"
                  >
                    <div className="font-mono text-[11px] font-semibold text-emerald-700 dark:text-emerald-400">
                      {ex.syntax}
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">{ex.description}</div>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Saved Filter Presets Panel */}
          {showPresetsPanel && (
            <div
              data-testid="presets-panel"
              className="mt-2 p-3 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950/70 text-xs space-y-2.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-bold text-slate-800 dark:text-slate-100">
                  Saved Filter Presets
                </span>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={presetNameInput}
                    onChange={(e) => setPresetNameInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') handleSavePreset();
                    }}
                    placeholder="Preset name (e.g. Tier 1 SAS)"
                    aria-label="Preset name"
                    className="h-7 px-2.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                  />
                  <button
                    type="button"
                    data-testid="save-preset-btn"
                    onClick={handleSavePreset}
                    className="h-7 px-2.5 rounded bg-emerald-700 hover:bg-emerald-800 text-white font-semibold inline-flex items-center gap-1"
                  >
                    <Plus className="w-3 h-3" />
                    Save Current
                  </button>
                </div>
              </div>
              {workspace.presets.length === 0 ? (
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  No saved presets yet. Configure filters or search above and click Save Current.
                </p>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {workspace.presets.map((p) => (
                    <div
                      key={p.id}
                      className="inline-flex items-center rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 overflow-hidden"
                    >
                      <button
                        type="button"
                        onClick={() => handleApplyPreset(p)}
                        className="px-2.5 py-1 text-xs font-semibold text-slate-800 dark:text-slate-100 hover:bg-emerald-50 dark:hover:bg-emerald-950/40"
                      >
                        {p.name}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeletePreset(p.id)}
                        aria-label={`Delete preset ${p.name}`}
                        className="px-1.5 py-1 text-slate-400 hover:text-rose-600 border-l border-slate-200 dark:border-slate-700"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Advanced Multi-Facet Filters & Mute Blocklist Panel */}
          {showMoreFilters && (
            <div
              data-testid="more-filters-panel"
              className="mt-2 p-3.5 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950/70 text-xs space-y-3"
            >
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                <label className="space-y-1 block">
                  <span className="font-semibold text-slate-700 dark:text-slate-200 flex justify-between">
                    <span>Min Composite Score</span>
                    <span className="font-mono text-emerald-700 dark:text-emerald-400">
                      {advancedFacets.minScore > 0 ? `≥ ${advancedFacets.minScore}` : 'Any'}
                    </span>
                  </span>
                  <input
                    type="range"
                    min={0}
                    max={95}
                    step={5}
                    value={advancedFacets.minScore}
                    aria-label="Minimum score filter"
                    onChange={(e) =>
                      setAdvancedFacets((f) => ({ ...f, minScore: Number(e.target.value) }))
                    }
                    className="w-full accent-emerald-700"
                  />
                </label>

                <label className="space-y-1 block">
                  <span className="font-semibold text-slate-700 dark:text-slate-200">
                    Min Priority Tools
                  </span>
                  <select
                    aria-label="Minimum priority tools"
                    value={advancedFacets.minTools}
                    onChange={(e) =>
                      setAdvancedFacets((f) => ({ ...f, minTools: Number(e.target.value) }))
                    }
                    className="w-full h-8 px-2 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
                  >
                    <option value={0}>Any (0+)</option>
                    <option value={1}>1+ tools</option>
                    <option value={2}>2+ tools</option>
                    <option value={3}>3+ tools</option>
                    <option value={4}>4+ tools</option>
                  </select>
                </label>

                <label className="space-y-1 block">
                  <span className="font-semibold text-slate-700 dark:text-slate-200">
                    Tracking Status
                  </span>
                  <select
                    aria-label="Filter by tracking status"
                    value={advancedFacets.trackingStatus}
                    onChange={(e) =>
                      setAdvancedFacets((f) => ({
                        ...f,
                        trackingStatus: e.target.value as AdvancedFacets['trackingStatus'],
                      }))
                    }
                    className="w-full h-8 px-2 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
                  >
                    <option value="all">All (respects Hide toggle)</option>
                    <option value="new">New only</option>
                    <option value="saved">Saved only</option>
                    <option value="applied">Applied only</option>
                    <option value="skipped">Skipped only</option>
                  </select>
                </label>

                <label className="space-y-1 block">
                  <span className="font-semibold text-slate-700 dark:text-slate-200">
                    Custom Tag
                  </span>
                  <select
                    aria-label="Filter by tag"
                    value={advancedFacets.tagFilter}
                    onChange={(e) =>
                      setAdvancedFacets((f) => ({ ...f, tagFilter: e.target.value }))
                    }
                    className="w-full h-8 px-2 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
                  >
                    <option value="all">All Tags</option>
                    {allTagsCatalog.map((tag) => (
                      <option key={tag} value={tag}>
                        {tag}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <div className="flex flex-wrap items-center gap-4 pt-1">
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={advancedFacets.hasComp}
                    onChange={(e) =>
                      setAdvancedFacets((f) => ({ ...f, hasComp: e.target.checked }))
                    }
                    className="rounded border-slate-300 text-emerald-700"
                  />
                  <span>Has Compensation Mentioned</span>
                </label>
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={advancedFacets.multiCityOnly}
                    onChange={(e) =>
                      setAdvancedFacets((f) => ({ ...f, multiCityOnly: e.target.checked }))
                    }
                    className="rounded border-slate-300 text-emerald-700"
                  />
                  <span>Multi-City Only</span>
                </label>
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={advancedFacets.pinnedOnly}
                    onChange={(e) =>
                      setAdvancedFacets((f) => ({ ...f, pinnedOnly: e.target.checked }))
                    }
                    className="rounded border-slate-300 text-emerald-700"
                  />
                  <span>Pinned Only</span>
                </label>
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={advancedFacets.watchlistOnly}
                    onChange={(e) =>
                      setAdvancedFacets((f) => ({ ...f, watchlistOnly: e.target.checked }))
                    }
                    className="rounded border-slate-300 text-emerald-700"
                  />
                  <span>Watchlist Employers Only</span>
                </label>
              </div>

              {/* Employer & Keyword Mute Blocklist */}
              <div className="pt-2.5 border-t border-slate-200 dark:border-slate-800 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-bold text-slate-700 dark:text-slate-200">
                    Muted Companies &amp; Keywords ({workspace.mutedCompanies.length + workspace.mutedKeywords.length})
                  </span>
                  <div className="flex items-center gap-1.5">
                    <input
                      type="text"
                      value={muteKeywordInput}
                      onChange={(e) => setMuteKeywordInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') handleAddMuteKeyword();
                      }}
                      placeholder="Mute keyword (e.g. staffing)"
                      aria-label="Mute keyword"
                      className="h-7 px-2 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                    />
                    <button
                      type="button"
                      onClick={handleAddMuteKeyword}
                      className="h-7 px-2.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-semibold hover:bg-slate-100 dark:hover:bg-slate-800"
                    >
                      Mute
                    </button>
                  </div>
                </div>
                {(workspace.mutedCompanies.length > 0 || workspace.mutedKeywords.length > 0) && (
                  <div className="flex flex-wrap gap-1.5">
                    {workspace.mutedCompanies.map((key) => (
                      <button
                        key={`co-${key}`}
                        type="button"
                        data-testid={`unmute-company-${key}`}
                        onClick={() => onUnmuteCompany(key)}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-100 dark:bg-amber-950/60 text-amber-900 dark:text-amber-300 text-[11px] font-medium"
                      >
                        <span>Co: {workspace.mutedCompanyLabels[key] || key}</span>
                        <X className="w-3 h-3" />
                      </button>
                    ))}
                    {workspace.mutedKeywords.map((kw) => (
                      <button
                        key={`kw-${kw}`}
                        type="button"
                        onClick={() => handleRemoveMuteKeyword(kw)}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-200 dark:bg-slate-800 text-slate-800 dark:text-slate-200 text-[11px] font-medium"
                      >
                        <span>Kw: {kw}</span>
                        <X className="w-3 h-3" />
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* View Options Popover (Layout, Density, Columns, Pin-to-Top) */}
          {showViewOptions && (
            <div
              data-testid="view-options-panel"
              className="mt-2 p-3 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950/70 text-xs flex flex-wrap items-center justify-between gap-4"
            >
              <div className="flex flex-wrap items-center gap-4">
                <div className="flex items-center gap-1.5">
                  <span className="font-semibold text-slate-600 dark:text-slate-300">Layout:</span>
                  <div className="inline-flex rounded border border-slate-200 dark:border-slate-700 overflow-hidden">
                    <button
                      type="button"
                      data-testid="layout-table-btn"
                      onClick={() => setViewPref({ layout: 'table' })}
                      className={`h-7 px-2 inline-flex items-center gap-1 font-semibold ${
                        viewPrefs.layout === 'table'
                          ? 'bg-emerald-700 text-white'
                          : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      <Table className="w-3 h-3" /> Table
                    </button>
                    <button
                      type="button"
                      data-testid="layout-cards-btn"
                      onClick={() => setViewPref({ layout: 'cards' })}
                      className={`h-7 px-2 inline-flex items-center gap-1 font-semibold ${
                        viewPrefs.layout === 'cards'
                          ? 'bg-emerald-700 text-white'
                          : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      <LayoutGrid className="w-3 h-3" /> Cards
                    </button>
                  </div>
                </div>

                <div className="flex items-center gap-1.5">
                  <span className="font-semibold text-slate-600 dark:text-slate-300">Density:</span>
                  <div className="inline-flex rounded border border-slate-200 dark:border-slate-700 overflow-hidden">
                    {(['comfortable', 'compact'] as const).map((d) => (
                      <button
                        key={d}
                        type="button"
                        data-testid={`density-${d}-btn`}
                        onClick={() => setViewPref({ density: d })}
                        className={`h-7 px-2 capitalize font-semibold ${
                          viewPrefs.density === d
                            ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950'
                            : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300'
                        }`}
                      >
                        {d}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                  <span className="font-semibold text-slate-600 dark:text-slate-300">Columns:</span>
                  {(['vertical', 'tools', 'remote', 'posted', 'signals'] as ColumnKey[]).map((col) => (
                    <label key={col} className="inline-flex items-center gap-1 cursor-pointer capitalize">
                      <input
                        type="checkbox"
                        checked={viewPrefs.columns[col]}
                        onChange={() => toggleColumn(col)}
                        className="rounded border-slate-300 text-emerald-700"
                      />
                      <span>{col}</span>
                    </label>
                  ))}
                </div>
              </div>

              <div className="flex items-center gap-3">
                <label className="inline-flex items-center gap-1.5 cursor-pointer font-medium">
                  <input
                    type="checkbox"
                    checked={viewPrefs.pinToTop}
                    onChange={(e) => setViewPref({ pinToTop: e.target.checked })}
                    className="rounded border-slate-300 text-emerald-700"
                  />
                  <span>Pin starred to top</span>
                </label>
                {onOpenShortcuts && (
                  <button
                    type="button"
                    onClick={onOpenShortcuts}
                    className="text-emerald-700 dark:text-emerald-400 font-semibold hover:underline"
                  >
                    Keys (?)
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Quick Preset Chips (only shown when ≥1 saved preset exists) */}
          {workspace.presets.length > 0 && !showPresetsPanel && (
            <div className="flex flex-wrap items-center gap-1.5 pt-1 text-[11px]">
              <span className="text-slate-400 font-semibold">Presets:</span>
              {workspace.presets.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => handleApplyPreset(p)}
                  className="px-2 py-0.5 rounded-full border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:border-emerald-600 hover:text-emerald-700 dark:hover:text-emerald-400 font-medium"
                >
                  {p.name}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Persistent Skipped Jobs Log Panel */}
        {showSkippedLog && (
          <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50">
            <div className="flex items-center justify-between gap-3 mb-2">
              <div>
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200">
                  Skipped Jobs Log ({skippedLog.length})
                </h3>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Saved locally in your browser across refreshes and future scans.
                </p>
              </div>
              {skippedLog.length > 0 && (
                <button
                  type="button"
                  onClick={onClearSkippedLog}
                  className="h-7 px-2.5 rounded border border-rose-200 dark:border-rose-900 text-rose-700 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 text-xs font-semibold inline-flex items-center gap-1"
                >
                  <Trash2 className="w-3 h-3" />
                  Clear All
                </button>
              )}
            </div>
            {skippedLog.length === 0 ? (
              <p className="text-xs text-slate-500 dark:text-slate-400 py-2">
                No skipped jobs logged yet. Click Skip on any role to remember and hide it.
              </p>
            ) : (
              <div className="max-h-60 overflow-y-auto divide-y divide-slate-200/80 dark:divide-slate-800 rounded-md border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
                {skippedLog.map((entry) => {
                  const entryHref = safeExternalUrl(entry.apply_url);
                  return (
                    <div
                      key={`${entry.id}-${entry.fingerprint}`}
                      className="px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="font-semibold text-slate-900 dark:text-slate-100 truncate">
                          {entry.title}
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-x-1.5">
                          <span className="font-medium text-slate-700 dark:text-slate-300">{entry.company}</span>
                          {entry.location && (
                            <>
                              <span>·</span>
                              <span>{entry.location}</span>
                            </>
                          )}
                          <span>·</span>
                          <span className="font-mono tabular">Skipped {formatUtcAndIst(entry.skipped_at)}</span>
                        </div>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        {entryHref && (
                          <a
                            href={entryHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-slate-500 hover:text-emerald-700 dark:hover:text-emerald-400"
                            aria-label={`Open ${entry.title}`}
                          >
                            <ExternalLink className="w-3.5 h-3.5" />
                          </a>
                        )}
                        <button
                          type="button"
                          onClick={() => onRestoreSkipped(entry)}
                          className="h-6 px-2 rounded border border-slate-300 dark:border-slate-700 text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-1"
                        >
                          <RotateCcw className="w-3 h-3" />
                          Restore
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Bulk Tracking Action Bar */}
        {selectedIds.size > 0 && (
          <div className="px-4 py-2.5 bg-emerald-50/70 dark:bg-emerald-950/40 border-b border-emerald-200 dark:border-emerald-900 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-3">
              <span className="font-semibold text-emerald-900 dark:text-emerald-200 font-mono tabular">
                {selectedIds.size} selected
              </span>
              {selectedIds.size < filtered.length && (
                <button
                  type="button"
                  onClick={selectAllMatching}
                  className="text-emerald-700 dark:text-emerald-400 font-semibold hover:underline"
                >
                  Select all {filtered.length} matching
                </button>
              )}
              <button
                type="button"
                onClick={() => setSelectedIds(new Set())}
                className="text-slate-600 dark:text-slate-400 hover:underline"
              >
                Clear
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => applyBulk('applied')}
                className="h-7 px-2.5 rounded bg-emerald-700 hover:bg-emerald-800 text-white font-semibold inline-flex items-center gap-1"
              >
                <Check className="w-3 h-3" />
                Mark Applied
              </button>
              <button
                type="button"
                onClick={() => applyBulk('saved')}
                className="h-7 px-2.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 font-semibold hover:bg-slate-50"
              >
                Save
              </button>
              <button
                type="button"
                onClick={() => applyBulk('skipped')}
                className="h-7 px-2.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 font-semibold hover:bg-slate-50"
              >
                Skip
              </button>
              <button
                type="button"
                onClick={() => applyBulk('new')}
                className="h-7 px-2.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-500 dark:text-slate-400 font-medium hover:bg-slate-50"
              >
                Reset to New
              </button>
            </div>
          </div>
        )}

        {/* High-Density Data Table OR Card Grid */}
        {viewPrefs.layout === 'cards' ? (
          <div data-testid="cards-grid-view" className="p-4 grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
            {visibleRows.length === 0 ? (
              <div className="col-span-full py-12 text-center text-xs text-slate-500 dark:text-slate-400">
                No matching roles. Try clearing a filter.
              </div>
            ) : (
              visibleRows.map(({ job, liveTotal, liveBand, liveExcluded, ageHours }) => {
                const st = tracking[job.id] || 'new';
                const href = safeExternalUrl(resolveDirectApplyUrl(job));
                const rk = stableRoleKey(job);
                const pinned = pinnedSet.has(rk);
                return (
                  <div
                    key={job.id}
                    className={`p-3.5 rounded-lg border transition-colors space-y-2.5 ${
                      pinned
                        ? 'border-amber-400 dark:border-amber-600 bg-amber-50/30 dark:bg-amber-950/15'
                        : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900'
                    } ${liveExcluded ? 'opacity-60' : ''}`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <button
                          type="button"
                          onClick={() => onSelectJob(job)}
                          className="text-left text-sm font-bold text-slate-900 dark:text-white hover:text-emerald-700 dark:hover:text-emerald-400 line-clamp-2"
                        >
                          <HighlightText text={job.title} terms={highlightTerms} />
                        </button>
                        <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold text-slate-700 dark:text-slate-200">
                            <HighlightText text={job.company} terms={highlightTerms} />
                          </span>
                          <span>·</span>
                          <span className="text-emerald-700 dark:text-emerald-400">{job.remote_label}</span>
                        </div>
                      </div>
                      <div className="text-right shrink-0">
                        <div className="font-mono tabular text-lg font-bold text-emerald-700 dark:text-emerald-400 leading-none">
                          {liveTotal}
                        </div>
                        <div className="text-[10px] font-mono text-slate-400 mt-0.5">
                          {liveBand || '—'}
                        </div>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
                      {PRIORITY_TOOLS.map((tool) => {
                        const hit = job.matched.priority_tools.includes(tool);
                        return (
                          <span
                            key={tool}
                            className={`px-1.5 py-0.5 rounded ${
                              hit
                                ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 font-bold'
                                : 'text-slate-300 dark:text-slate-700'
                            }`}
                          >
                            {tool}
                          </span>
                        );
                      })}
                    </div>
                    <div className="pt-2 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between gap-2 text-xs">
                      <span className="font-mono tabular text-[11px] text-slate-500">{formatAgeHours(ageHours)}</span>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => onTogglePin(job)}
                          aria-label={pinned ? `Unpin ${job.title}` : `Pin ${job.title}`}
                          className={pinned ? 'text-amber-600 dark:text-amber-400' : 'text-slate-400 hover:text-amber-600'}
                        >
                          {pinned ? <PinOff className="w-3.5 h-3.5" /> : <Pin className="w-3.5 h-3.5" />}
                        </button>
                        <button
                          type="button"
                          onClick={() => onTrackingChange(job.id, st === 'skipped' ? 'new' : 'skipped')}
                          className="text-[11px] font-semibold text-slate-500 hover:text-rose-600"
                        >
                          {st === 'skipped' ? 'Undo' : 'Skip'}
                        </button>
                        {href && (
                          <a
                            href={href}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-400 hover:underline"
                          >
                            Apply <ExternalLink className="w-3 h-3" />
                          </a>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 bg-slate-50/70 dark:bg-slate-950/40">
                <th className="py-2.5 pl-4 pr-2 w-8">
                  <input
                    type="checkbox"
                    checked={allVisibleSelected}
                    onChange={toggleAllVisible}
                    aria-label="Select all visible roles"
                    className="rounded border-slate-300 text-emerald-700 focus:ring-emerald-600"
                  />
                </th>
                <th className="py-2.5 px-2 w-16 text-right">Score</th>
                <th className="py-2.5 px-3">Role &amp; Employer</th>
                {viewPrefs.columns.vertical && <th className="py-2.5 px-3">Vertical</th>}
                {viewPrefs.columns.tools && <th className="py-2.5 px-3">JD Tool Priority</th>}
                {viewPrefs.columns.remote && <th className="py-2.5 px-3">Remote Scope</th>}
                {viewPrefs.columns.signals && <th className="py-2.5 px-3">Comp / Exp</th>}
                {viewPrefs.columns.posted && <th className="py-2.5 px-3 text-right">Posted</th>}
                <th className="py-2.5 pl-2 pr-4 text-right">Track / Link</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80 text-xs">
              {visibleRows.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-12 px-4 text-center">
                    <SlidersHorizontal className="w-6 h-6 text-slate-300 dark:text-slate-700 mx-auto mb-2" />
                    <div className="text-sm font-semibold text-slate-700 dark:text-slate-200">
                      No remote credit risk analytics roles match these filters
                    </div>
                    <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                      Try clearing a tool filter or expanding the posting time window.
                    </p>
                    <button
                      type="button"
                      onClick={resetFilters}
                      className="mt-3 h-8 px-3.5 rounded-md bg-emerald-700 text-white text-xs font-semibold hover:bg-emerald-800"
                    >
                      Clear filters
                    </button>
                  </td>
                </tr>
              ) : (
                visibleRows.map(({ job, liveTotal, liveBand, liveExcluded, ageHours }, rowIdx) => {
                  const selected = selectedIds.has(job.id);
                  const focused = rowIdx === focusedRowIdx;
                  const rk = stableRoleKey(job);
                  const pinned = pinnedSet.has(rk);
                  const roleNote = workspace.notes[rk];
                  const roleTags = workspace.tags[rk] || [];
                  const jdSig = viewPrefs.columns.signals ? extractJdSignals(job) : null;
                  const st = tracking[job.id] || 'new';
                  const href = safeExternalUrl(resolveDirectApplyUrl(job));
                  const py = viewPrefs.density === 'compact' ? 'py-1.5' : 'py-2.5';
                  return (
                    <tr
                      key={job.id}
                      data-focused={focused ? 'true' : undefined}
                      onClick={() => setFocusedRowIdx(rowIdx)}
                      className={`hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors ${
                        liveExcluded ? 'opacity-60' : ''
                      } ${selected ? 'bg-emerald-50/40 dark:bg-emerald-950/20' : ''} ${
                        pinned ? 'bg-amber-50/30 dark:bg-amber-950/15' : ''
                      } ${focused ? 'ring-1 ring-inset ring-emerald-500/80' : ''}`}
                    >
                      <td className={`${py} pl-4 pr-2 align-top`}>
                        <input
                          type="checkbox"
                          checked={selected}
                          onChange={() => toggleOne(job.id)}
                          aria-label={`Select ${job.title}`}
                          className="mt-0.5 rounded border-slate-300 text-emerald-700 focus:ring-emerald-600"
                        />
                      </td>
                      <td className={`${py} px-2 text-right align-top`}>
                        <div
                          className={`font-mono tabular text-sm font-bold ${
                            liveExcluded
                              ? 'text-rose-600 dark:text-rose-400'
                              : liveBand === 'Tier 1'
                                ? 'text-emerald-700 dark:text-emerald-400'
                                : liveBand === 'Tier 2'
                                  ? 'text-sky-700 dark:text-sky-400'
                                  : 'text-amber-700 dark:text-amber-400'
                          }`}
                        >
                          {liveTotal}
                        </div>
                        <div className="text-[10px] text-slate-400 font-mono">
                          {liveExcluded ? liveExcluded.replace(/_/g, ' ') : liveBand || '—'}
                        </div>
                      </td>
                      <td className={`${py} px-3 align-top max-w-md`}>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {pinned && (
                            <span
                              data-testid="pinned-badge"
                              title="Pinned priority role"
                              className="text-amber-600 dark:text-amber-400 shrink-0"
                            >
                              <Pin className="w-3 h-3 fill-current" />
                            </span>
                          )}
                          <button
                            type="button"
                            onClick={() => onSelectJob(job)}
                            className="text-left text-xs sm:text-[13px] font-semibold text-slate-900 dark:text-slate-100 hover:text-emerald-700 dark:hover:text-emerald-400 leading-snug"
                          >
                            <HighlightText text={job.title} terms={highlightTerms} />
                          </button>
                          {ageHours !== null && ageHours <= 24 && !job.reposted && (
                            <span className="px-1.5 py-0.5 rounded bg-emerald-100 dark:bg-emerald-950/70 text-emerald-800 dark:text-emerald-300 text-[10px] font-bold uppercase">
                              New
                            </span>
                          )}
                          {job.reposted && (
                            <span
                              data-testid="repost-badge"
                              title={
                                job.original_posted_at
                                  ? `Originally posted: ${formatUtcAndIst(job.original_posted_at)}`
                                  : 'Detected repost'
                              }
                              className="px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-950/70 text-amber-800 dark:text-amber-300 text-[10px] font-bold uppercase"
                            >
                              Repost
                            </span>
                          )}
                          {roleNote?.text && (
                            <span
                              data-testid="note-indicator"
                              title={roleNote.text}
                              className="text-amber-600 dark:text-amber-400 shrink-0"
                            >
                              <StickyNote className="w-3 h-3" />
                            </span>
                          )}
                          {roleTags.slice(0, 2).map((tag) => (
                            <span
                              key={tag}
                              data-testid="row-tag-chip"
                              className="px-1.5 py-0.5 rounded-full bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300 text-[10px] font-semibold"
                            >
                              {tag}
                            </span>
                          ))}
                        </div>
                        <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-x-1.5">
                          <span className="font-medium text-slate-700 dark:text-slate-300">
                            <HighlightText text={job.company} terms={highlightTerms} />
                          </span>
                          <button
                            type="button"
                            onClick={() => onMuteCompany(job.company)}
                            title={`Mute all roles from ${job.company}`}
                            aria-label={`Mute company ${job.company}`}
                            className="text-slate-300 dark:text-slate-600 hover:text-amber-600 dark:hover:text-amber-400 transition-colors"
                          >
                            <Ban className="w-3 h-3" />
                          </button>
                          {job.tier && (
                            <>
                              <span>·</span>
                              <span className="font-mono">Tier {job.tier}</span>
                            </>
                          )}
                          <span>·</span>
                          <span>{job.platforms.join(' + ')}</span>
                        </div>
                      </td>
                      {viewPrefs.columns.vertical && (
                        <td className={`${py} px-3 align-top whitespace-nowrap`}>
                          <div className="font-medium text-slate-800 dark:text-slate-200">
                            {verticalMap.get(job.primary_vertical)?.shortName || job.primary_vertical}
                          </div>
                          {job.verticals.length > 1 && (
                            <div className="text-[10px] text-slate-400">
                              +{job.verticals.length - 1} cross-vertical
                            </div>
                          )}
                        </td>
                      )}
                      {viewPrefs.columns.tools && (
                        <td className={`${py} px-3 align-top whitespace-nowrap`}>
                          <div className="flex items-center gap-1.5 font-mono text-[11px]">
                            {PRIORITY_TOOLS.map((tool) => {
                              const hit = job.matched.priority_tools.includes(tool);
                              return (
                                <span
                                  key={tool}
                                  className={
                                    hit
                                      ? 'font-bold text-slate-900 dark:text-white underline decoration-emerald-600 decoration-2 underline-offset-4'
                                      : 'text-slate-300 dark:text-slate-700'
                                  }
                                >
                                  {tool}
                                </span>
                              );
                            })}
                          </div>
                          <div className="mt-0.5 text-[10px] font-mono tabular text-slate-400">
                            {job.score?.tools ?? 0}/{config.scoring.weights.tools} tool pts
                          </div>
                        </td>
                      )}
                      {viewPrefs.columns.remote && (
                        <td className={`${py} px-3 align-top whitespace-nowrap`}>
                          <div className="inline-flex items-center gap-1.5">
                            <span
                              className={
                                job.is_remote
                                  ? 'text-emerald-700 dark:text-emerald-400 font-medium'
                                  : 'text-rose-600 dark:text-rose-400 font-medium'
                              }
                            >
                              {job.remote_label}
                            </span>
                            {(job.cities?.length ?? 0) > 1 && (
                              <span
                                data-testid="multi-city-badge"
                                title={`All cities: ${job.cities.join(', ')}`}
                                className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 text-[10px] font-mono font-semibold"
                              >
                                +{job.cities.length - 1}
                              </span>
                            )}
                          </div>
                        </td>
                      )}
                      {viewPrefs.columns.signals && jdSig && (
                        <td className={`${py} px-3 align-top whitespace-nowrap font-mono text-[11px]`}>
                          <div className="text-slate-800 dark:text-slate-200">
                            {jdSig.compensation || '—'}
                          </div>
                          <div className="text-[10px] text-slate-400">
                            {[jdSig.experience, jdSig.employmentType].filter(Boolean).join(' · ') || '—'}
                          </div>
                        </td>
                      )}
                      {viewPrefs.columns.posted && (
                        <td className={`${py} px-3 align-top text-right whitespace-nowrap font-mono tabular text-slate-600 dark:text-slate-300`}>
                          <div>{formatAgeHours(ageHours)}</div>
                          {job.applicants_n !== null && job.applicants_n !== undefined && (
                            <div className="text-[10px] text-slate-400">{job.applicants_n} appl.</div>
                          )}
                        </td>
                      )}
                      <td className={`${py} pl-2 pr-4 align-top text-right whitespace-nowrap`}>
                        <div className="inline-flex items-center gap-2">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onTogglePin(job);
                            }}
                            aria-label={pinned ? `Unpin ${job.title}` : `Pin ${job.title}`}
                            title={pinned ? 'Unpin role' : 'Pin priority role to top'}
                            className={
                              pinned
                                ? 'text-amber-600 dark:text-amber-400'
                                : 'text-slate-300 dark:text-slate-600 hover:text-amber-600 dark:hover:text-amber-400'
                            }
                          >
                            {pinned ? <PinOff className="w-3.5 h-3.5" /> : <Pin className="w-3.5 h-3.5" />}
                          </button>
                          <select
                            aria-label={`Track status for ${job.title}`}
                            value={st}
                            onChange={(e) => onTrackingChange(job.id, e.target.value as TrackingStatus)}
                            className={`h-6 px-1.5 rounded border text-[10px] font-bold uppercase bg-white dark:bg-slate-950 ${
                              st === 'applied'
                                ? 'border-emerald-300 text-emerald-700 dark:border-emerald-800 dark:text-emerald-400'
                                : st === 'saved'
                                  ? 'border-sky-300 text-sky-700 dark:border-sky-800 dark:text-sky-400'
                                  : st === 'skipped'
                                    ? 'border-rose-300 text-rose-600 dark:border-rose-800 dark:text-rose-400'
                                    : 'border-slate-200 text-slate-500 dark:border-slate-700 dark:text-slate-400'
                            }`}
                          >
                            <option value="new">New</option>
                            <option value="saved">Saved</option>
                            <option value="applied">Applied</option>
                            <option value="skipped">Skipped</option>
                          </select>
                          <button
                            type="button"
                            onClick={() => onTrackingChange(job.id, st === 'skipped' ? 'new' : 'skipped')}
                            title={st === 'skipped' ? 'Restore job' : 'Skip job and save to Skipped Log'}
                            aria-label={st === 'skipped' ? `Restore ${job.title}` : `Skip ${job.title}`}
                            className="inline-flex items-center gap-0.5 text-[11px] font-semibold text-slate-500 hover:text-rose-600 dark:hover:text-rose-400"
                          >
                            <Ban className="w-3 h-3" />
                            <span>{st === 'skipped' ? 'Undo' : 'Skip'}</span>
                          </button>
                          {href && (
                            <a
                              href={href}
                              target="_blank"
                              rel="noopener noreferrer"
                              aria-label={`Apply to ${job.title}`}
                              className="text-slate-500 hover:text-emerald-700 dark:hover:text-emerald-400"
                            >
                              <ExternalLink className="w-3.5 h-3.5" />
                            </a>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        )}

        {filtered.length > 0 && (
          <div className="px-4 py-3 border-t border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="flex items-center gap-2 text-slate-500 dark:text-slate-400">
              <span>Per page:</span>
              <div className="inline-flex rounded border border-slate-200 dark:border-slate-700 overflow-hidden font-semibold">
                {([50, 100, 'all'] as const).map((sz) => (
                  <button
                    key={String(sz)}
                    type="button"
                    onClick={() => setPageSize(sz)}
                    className={`px-2 py-1 transition-colors ${
                      pageSize === sz
                        ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950'
                        : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                    }`}
                  >
                    {sz === 'all' ? `All (${filtered.length})` : sz}
                  </button>
                ))}
              </div>
            </div>
            {totalPages > 1 && (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={safePage <= 1}
                  onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                  className="h-7 px-2.5 rounded border border-slate-200 dark:border-slate-700 font-semibold text-slate-700 dark:text-slate-200 disabled:opacity-40 hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  Prev
                </button>
                <span className="font-mono tabular text-slate-600 dark:text-slate-300 px-1">
                  Page {safePage} of {totalPages}
                </span>
                <button
                  type="button"
                  disabled={safePage >= totalPages}
                  onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                  className="h-7 px-2.5 rounded border border-slate-200 dark:border-slate-700 font-semibold text-slate-700 dark:text-slate-200 disabled:opacity-40 hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  Next
                </button>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

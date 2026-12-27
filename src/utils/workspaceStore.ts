import type { PriorityToolKey, ScoredJobRecord, VerticalId } from '../scanner/types';
import { normCompany } from '../scanner/scoring';
import type { DomainGroupFilter, ShortlistFilterPrefs, SourcePlatformFilter } from './format';

export const WORKSPACE_STORAGE_KEY = 'rcra_workspace_v1';
export const BOOTSTRAP_CACHE_KEY = 'rcra_bootstrap_cache_v1';
export const LAST_VISIT_KEY = 'rcra_last_visit_v1';

export type WorkspaceNavTab =
  | 'shortlist'
  | 'tracker'
  | 'insights'
  | 'employers'
  | 'launcher'
  | 'coverage'
  | 'logic';

export type CrmStage = 'saved' | 'applied' | 'screen' | 'interview' | 'offer' | 'closed';

export type ColumnKey = 'vertical' | 'tools' | 'remote' | 'posted' | 'signals' | 'tags';

export type TrackingFilterValue = 'all' | 'new' | 'saved' | 'applied' | 'skipped';

export interface AdvancedFacets {
  minScore: number;
  minTools: number;
  trackingStatus: TrackingFilterValue;
  hasComp: boolean;
  multiCityOnly: boolean;
  pinnedOnly: boolean;
  watchlistOnly: boolean;
  tagFilter: string;
}

export const DEFAULT_ADVANCED_FACETS: AdvancedFacets = {
  minScore: 0,
  minTools: 0,
  trackingStatus: 'all',
  hasComp: false,
  multiCityOnly: false,
  pinnedOnly: false,
  watchlistOnly: false,
  tagFilter: 'all',
};

export interface SavedFilterPreset {
  id: string;
  name: string;
  filters: ShortlistFilterPrefs;
  searchQuery: string;
  advancedFacets: AdvancedFacets;
  createdAt: string;
}

export interface RoleNote {
  text: string;
  updatedAt: string;
}

export interface CrmChecklistItem {
  id: string;
  label: string;
  done: boolean;
}

export interface CrmContact {
  id: string;
  name: string;
  role: string;
  contact: string;
  status: string;
  date: string;
}

export interface CrmRecord {
  stage: CrmStage;
  followUpAt: string | null;
  followUpNote: string;
  checklist: CrmChecklistItem[];
  contacts: CrmContact[];
  updatedAt: string;
}

export interface ViewPrefs {
  layout: 'table' | 'cards';
  density: 'comfortable' | 'compact';
  columns: Record<ColumnKey, boolean>;
  pinToTop: boolean;
}

export interface CustomSearchDef {
  id: string;
  label: string;
  platform: 'linkedin' | 'naukri';
  keywords: string;
  location: string;
  recencyHours: 24 | 72 | 168;
}

export interface ActivityEntry {
  id: string;
  at: string;
  kind: string;
  summary: string;
  jobId?: string;
  roleKey?: string;
}

export interface WatchRule {
  id: string;
  name: string;
  query: string;
  minScore: number;
  tools: PriorityToolKey[];
  enabled: boolean;
  createdAt: string;
}

export interface AppPrefs {
  defaultTab: WorkspaceNavTab;
  titleUnreadBadge: boolean;
  compactHeader: boolean;
  highContrast: boolean;
  reducedMotion: boolean;
}

export interface WorkspaceState {
  version: 1;
  presets: SavedFilterPreset[];
  mutedCompanies: string[];
  mutedCompanyLabels: Record<string, string>;
  mutedKeywords: string[];
  pinnedRoleKeys: string[];
  notes: Record<string, RoleNote>;
  tags: Record<string, string[]>;
  customTagCatalog: string[];
  crm: Record<string, CrmRecord>;
  viewPrefs: ViewPrefs;
  userSkillProfile: string[];
  watchlistEmployers: string[];
  customSearches: CustomSearchDef[];
  activityLog: ActivityEntry[];
  watchRules: WatchRule[];
  appPrefs: AppPrefs;
}

export const DEFAULT_VIEW_PREFS: ViewPrefs = {
  layout: 'table',
  density: 'comfortable',
  columns: {
    vertical: true,
    tools: true,
    remote: true,
    posted: true,
    signals: false,
    tags: true,
  },
  pinToTop: true,
};

export const DEFAULT_USER_SKILLS: string[] = [
  'SAS',
  'SQL',
  'Python',
  'Excel',
  'Power BI',
  'AWS',
  'Tableau',
  'Snowflake',
  'Databricks',
  'Spark',
  'Alteryx',
  'Dashboarding',
];

export const STARTER_TAGS: string[] = [
  'Referral',
  'High Comp',
  'Strong SAS',
  'Hiring Manager',
  'Follow Up',
];

export const DEFAULT_APP_PREFS: AppPrefs = {
  defaultTab: 'shortlist',
  titleUnreadBadge: false,
  compactHeader: false,
  highContrast: false,
  reducedMotion: false,
};

export const DEFAULT_CHECKLIST_TEMPLATES: string[] = [
  'Tailor resume for role',
  'Review SAS/SQL/Python case prep',
  'Identify hiring manager / recruiter',
  'Request referral if available',
  'Send follow-up message',
];

export function createDefaultWorkspaceState(): WorkspaceState {
  return {
    version: 1,
    presets: [],
    mutedCompanies: [],
    mutedCompanyLabels: {},
    mutedKeywords: [],
    pinnedRoleKeys: [],
    notes: {},
    tags: {},
    customTagCatalog: [],
    crm: {},
    viewPrefs: {
      layout: DEFAULT_VIEW_PREFS.layout,
      density: DEFAULT_VIEW_PREFS.density,
      columns: { ...DEFAULT_VIEW_PREFS.columns },
      pinToTop: DEFAULT_VIEW_PREFS.pinToTop,
    },
    userSkillProfile: [...DEFAULT_USER_SKILLS],
    watchlistEmployers: [],
    customSearches: [],
    activityLog: [],
    watchRules: [],
    appPrefs: { ...DEFAULT_APP_PREFS },
  };
}

export function stableRoleKey(
  job: Pick<ScoredJobRecord, 'id' | 'role_key' | 'company' | 'title'>
): string {
  if (job.role_key && job.role_key.trim()) return job.role_key.trim();
  const c = normCompany(job.company || '');
  const t = (job.title || '').toLowerCase().trim().replace(/\s+/g, ' ');
  return c || t ? `${c}|${t}` : job.id;
}

export function normalizeCompanyMuteKey(company: string): string {
  const n = normCompany(company || '');
  return n || (company || '').toLowerCase().trim();
}

export function isJobMuted(
  job: Pick<ScoredJobRecord, 'company' | 'title' | 'excerpt' | 'description'>,
  mutedCompanies: string[],
  mutedKeywords: string[]
): boolean {
  if (mutedCompanies.length > 0) {
    const ck = normalizeCompanyMuteKey(job.company);
    if (mutedCompanies.includes(ck)) return true;
  }
  if (mutedKeywords.length > 0) {
    const hay = `${job.title || ''} ${job.company || ''}`.toLowerCase();
    for (const kw of mutedKeywords) {
      const needle = kw.trim().toLowerCase();
      if (needle && hay.includes(needle)) return true;
    }
  }
  return false;
}

function asStringArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const x of val) {
    if (typeof x !== 'string') continue;
    const t = x.trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

function normalizeFacets(raw: unknown): AdvancedFacets {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_ADVANCED_FACETS };
  const r = raw as Partial<AdvancedFacets>;
  const validTrack = new Set<TrackingFilterValue>(['all', 'new', 'saved', 'applied', 'skipped']);
  return {
    minScore: typeof r.minScore === 'number' && Number.isFinite(r.minScore) ? Math.max(0, Math.min(100, r.minScore)) : 0,
    minTools: typeof r.minTools === 'number' && Number.isFinite(r.minTools) ? Math.max(0, Math.min(6, r.minTools)) : 0,
    trackingStatus:
      typeof r.trackingStatus === 'string' && validTrack.has(r.trackingStatus as TrackingFilterValue)
        ? (r.trackingStatus as TrackingFilterValue)
        : 'all',
    hasComp: Boolean(r.hasComp),
    multiCityOnly: Boolean(r.multiCityOnly),
    pinnedOnly: Boolean(r.pinnedOnly),
    watchlistOnly: Boolean(r.watchlistOnly),
    tagFilter: typeof r.tagFilter === 'string' && r.tagFilter ? r.tagFilter : 'all',
  };
}

export function normalizeWorkspaceState(raw: unknown): WorkspaceState {
  const base = createDefaultWorkspaceState();
  if (!raw || typeof raw !== 'object') return base;
  const r = raw as Record<string, unknown>;

  if (Array.isArray(r.presets)) {
    base.presets = r.presets
      .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === 'object' && typeof (p as Record<string, unknown>).id === 'string' && typeof (p as Record<string, unknown>).name === 'string'))
      .map((p) => ({
        id: String(p.id),
        name: String(p.name).slice(0, 60),
        filters: p.filters as ShortlistFilterPrefs,
        searchQuery: typeof p.searchQuery === 'string' ? p.searchQuery : '',
        advancedFacets: normalizeFacets(p.advancedFacets),
        createdAt: typeof p.createdAt === 'string' ? p.createdAt : new Date().toISOString(),
      }))
      .slice(0, 40);
  }

  base.mutedCompanies = asStringArray(r.mutedCompanies);
  if (r.mutedCompanyLabels && typeof r.mutedCompanyLabels === 'object') {
    const lbl: Record<string, string> = {};
    for (const [k, v] of Object.entries(r.mutedCompanyLabels as Record<string, unknown>)) {
      if (typeof v === 'string') lbl[k] = v;
    }
    base.mutedCompanyLabels = lbl;
  }
  base.mutedKeywords = asStringArray(r.mutedKeywords);
  base.pinnedRoleKeys = asStringArray(r.pinnedRoleKeys);

  if (r.notes && typeof r.notes === 'object') {
    const notes: Record<string, RoleNote> = {};
    for (const [k, v] of Object.entries(r.notes as Record<string, unknown>)) {
      if (v && typeof v === 'object' && typeof (v as Record<string, unknown>).text === 'string') {
        notes[k] = {
          text: String((v as Record<string, unknown>).text),
          updatedAt:
            typeof (v as Record<string, unknown>).updatedAt === 'string'
              ? String((v as Record<string, unknown>).updatedAt)
              : new Date().toISOString(),
        };
      }
    }
    base.notes = notes;
  }

  if (r.tags && typeof r.tags === 'object') {
    const tags: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(r.tags as Record<string, unknown>)) {
      const clean = asStringArray(v);
      if (clean.length > 0) tags[k] = clean;
    }
    base.tags = tags;
  }
  base.customTagCatalog = asStringArray(r.customTagCatalog);

  if (r.crm && typeof r.crm === 'object') {
    const validStages = new Set<CrmStage>(['saved', 'applied', 'screen', 'interview', 'offer', 'closed']);
    const crm: Record<string, CrmRecord> = {};
    for (const [k, v] of Object.entries(r.crm as Record<string, unknown>)) {
      if (!v || typeof v !== 'object') continue;
      const rec = v as Record<string, unknown>;
      const stage =
        typeof rec.stage === 'string' && validStages.has(rec.stage as CrmStage)
          ? (rec.stage as CrmStage)
          : 'saved';
      const checklist = Array.isArray(rec.checklist)
        ? rec.checklist
            .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object' && typeof (c as Record<string, unknown>).label === 'string'))
            .map((c) => ({
              id: typeof c.id === 'string' ? c.id : `chk-${Math.random().toString(36).slice(2, 8)}`,
              label: String(c.label),
              done: Boolean(c.done),
            }))
        : [];
      const contacts = Array.isArray(rec.contacts)
        ? rec.contacts
            .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object' && typeof (c as Record<string, unknown>).name === 'string'))
            .map((c) => ({
              id: typeof c.id === 'string' ? c.id : `ct-${Math.random().toString(36).slice(2, 8)}`,
              name: String(c.name),
              role: typeof c.role === 'string' ? c.role : 'Recruiter',
              contact: typeof c.contact === 'string' ? c.contact : '',
              status: typeof c.status === 'string' ? c.status : 'Outreach sent',
              date: typeof c.date === 'string' ? c.date : new Date().toISOString().slice(0, 10),
            }))
        : [];
      crm[k] = {
        stage,
        followUpAt: typeof rec.followUpAt === 'string' && rec.followUpAt ? rec.followUpAt : null,
        followUpNote: typeof rec.followUpNote === 'string' ? rec.followUpNote : '',
        checklist,
        contacts,
        updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : new Date().toISOString(),
      };
    }
    base.crm = crm;
  }

  if (r.viewPrefs && typeof r.viewPrefs === 'object') {
    const vp = r.viewPrefs as Record<string, unknown>;
    const cols = vp.columns && typeof vp.columns === 'object' ? (vp.columns as Record<string, unknown>) : {};
    base.viewPrefs = {
      layout: vp.layout === 'cards' ? 'cards' : 'table',
      density: vp.density === 'compact' ? 'compact' : 'comfortable',
      columns: {
        vertical: typeof cols.vertical === 'boolean' ? cols.vertical : true,
        tools: typeof cols.tools === 'boolean' ? cols.tools : true,
        remote: typeof cols.remote === 'boolean' ? cols.remote : true,
        posted: typeof cols.posted === 'boolean' ? cols.posted : true,
        signals: typeof cols.signals === 'boolean' ? cols.signals : false,
        tags: typeof cols.tags === 'boolean' ? cols.tags : true,
      },
      pinToTop: typeof vp.pinToTop === 'boolean' ? vp.pinToTop : true,
    };
  }

  if (Array.isArray(r.userSkillProfile)) {
    base.userSkillProfile = asStringArray(r.userSkillProfile);
  }
  base.watchlistEmployers = asStringArray(r.watchlistEmployers);

  if (Array.isArray(r.customSearches)) {
    base.customSearches = r.customSearches
      .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object' && typeof (s as Record<string, unknown>).keywords === 'string'))
      .map((s) => ({
        id: typeof s.id === 'string' ? s.id : `cs-${Math.random().toString(36).slice(2, 8)}`,
        label: typeof s.label === 'string' && s.label.trim() ? s.label.trim() : String(s.keywords),
        platform: s.platform === 'naukri' ? 'naukri' : 'linkedin',
        keywords: String(s.keywords),
        location: typeof s.location === 'string' ? s.location : 'India',
        recencyHours: s.recencyHours === 24 || s.recencyHours === 168 ? s.recencyHours : 72,
      }))
      .slice(0, 50);
  }

  if (Array.isArray(r.activityLog)) {
    base.activityLog = r.activityLog
      .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === 'object' && typeof (a as Record<string, unknown>).summary === 'string'))
      .map((a) => ({
        id: typeof a.id === 'string' ? a.id : `act-${Math.random().toString(36).slice(2, 8)}`,
        at: typeof a.at === 'string' ? a.at : new Date().toISOString(),
        kind: typeof a.kind === 'string' ? a.kind : 'update',
        summary: String(a.summary),
        jobId: typeof a.jobId === 'string' ? a.jobId : undefined,
        roleKey: typeof a.roleKey === 'string' ? a.roleKey : undefined,
      }))
      .slice(0, 300);
  }

  if (Array.isArray(r.watchRules)) {
    base.watchRules = r.watchRules
      .filter((w): w is Record<string, unknown> => Boolean(w && typeof w === 'object' && typeof (w as Record<string, unknown>).name === 'string'))
      .map((w) => ({
        id: typeof w.id === 'string' ? w.id : `wr-${Math.random().toString(36).slice(2, 8)}`,
        name: String(w.name).slice(0, 60),
        query: typeof w.query === 'string' ? w.query : '',
        minScore: typeof w.minScore === 'number' && Number.isFinite(w.minScore) ? Math.max(0, Math.min(100, w.minScore)) : 0,
        tools: asStringArray(w.tools) as PriorityToolKey[],
        enabled: typeof w.enabled === 'boolean' ? w.enabled : true,
        createdAt: typeof w.createdAt === 'string' ? w.createdAt : new Date().toISOString(),
      }))
      .slice(0, 30);
  }

  if (r.appPrefs && typeof r.appPrefs === 'object') {
    const ap = r.appPrefs as Record<string, unknown>;
    const validTabs = new Set<WorkspaceNavTab>([
      'shortlist',
      'tracker',
      'insights',
      'employers',
      'launcher',
      'coverage',
      'logic',
    ]);
    base.appPrefs = {
      defaultTab:
        typeof ap.defaultTab === 'string' && validTabs.has(ap.defaultTab as WorkspaceNavTab)
          ? (ap.defaultTab as WorkspaceNavTab)
          : 'shortlist',
      titleUnreadBadge: Boolean(ap.titleUnreadBadge),
      compactHeader: Boolean(ap.compactHeader),
      highContrast: Boolean(ap.highContrast),
      reducedMotion: Boolean(ap.reducedMotion),
    };
  }

  return base;
}

export function loadWorkspaceState(): WorkspaceState {
  if (typeof localStorage === 'undefined') return createDefaultWorkspaceState();
  try {
    const raw = localStorage.getItem(WORKSPACE_STORAGE_KEY);
    if (!raw) return createDefaultWorkspaceState();
    return normalizeWorkspaceState(JSON.parse(raw));
  } catch {
    return createDefaultWorkspaceState();
  }
}

export function saveWorkspaceState(state: WorkspaceState): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota errors
  }
}

export function recordActivity(
  state: WorkspaceState,
  kind: string,
  summary: string,
  meta?: { jobId?: string; roleKey?: string }
): WorkspaceState {
  const entry: ActivityEntry = {
    id: `act-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    at: new Date().toISOString(),
    kind,
    summary,
    jobId: meta?.jobId,
    roleKey: meta?.roleKey,
  };
  return {
    ...state,
    activityLog: [entry, ...state.activityLog].slice(0, 300),
  };
}

export function createDefaultCrmRecord(stage: CrmStage = 'saved'): CrmRecord {
  const now = new Date().toISOString();
  return {
    stage,
    followUpAt: null,
    followUpNote: '',
    checklist: DEFAULT_CHECKLIST_TEMPLATES.map((label, idx) => ({
      id: `tpl-${idx}-${Date.now()}`,
      label,
      done: false,
    })),
    contacts: [],
    updatedAt: now,
  };
}

export interface ShortlistJumpPatch {
  searchQuery?: string;
  windowFilter?: '24' | '30' | '72' | '168' | '1080' | 'all';
  verticalFilter?: VerticalId | 'all';
  domainGroup?: DomainGroupFilter;
  sourceFilter?: SourcePlatformFilter;
  toolFilter?: 'all' | 'SAS' | 'SQL' | 'Python' | 'Excel' | 'Power BI' | 'AWS' | 'SAS+SQL';
  tierFilter?: string;
  remoteScope?: 'all' | 'remote_india' | 'remote_global';
  sortBy?: ShortlistFilterPrefs['sortBy'];
  minScore?: number;
  minTools?: number;
  hideReposts?: boolean;
  onlyNew?: boolean;
}

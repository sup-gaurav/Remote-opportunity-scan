export type PriorityToolKey = 'SAS' | 'SQL' | 'Python' | 'Excel' | 'Power BI' | 'AWS';

export type VerticalId =
  | 'retail_consumer'
  | 'wholesale_corporate'
  | 'regulatory_ifrs9'
  | 'portfolio_strategy'
  | 'model_risk_validation'
  | 'data_bi_analytics'
  | 'data_engineering';

export type RemoteType = 'remote_india' | 'remote_global' | 'remote_regional' | 'onsite_or_hybrid';

export interface VerticalDefinition {
  id: VerticalId;
  name: string;
  shortName: string;
  description: string;
  accent: string;
  patterns: string[];
  keyFocus: string[];
}

export interface PriorityToolConfig {
  key: PriorityToolKey;
  rank: 1 | 2 | 3 | 4 | 5 | 6;
  label: string;
  points: number;
  pattern: string;
  rationale: string;
}

export interface AtsConfig {
  type:
    | 'workday'
    | 'oracle'
    | 'greenhouse'
    | 'lever'
    | 'smartrecruiters'
    | 'ashby'
    | 'eightfold'
    | 'workable'
    | 'bamboohr'
    | 'recruitee';
  host?: string;
  site?: string;
  board?: string;
  company?: string;
  domain?: string;
  api_mode?: 'pcsx' | 'v2';
  slug?: string;
  location_id?: string;
  verified?: boolean;
}

export interface EmployerRecord {
  n: number;
  id: string;
  name: string;
  category: string;
  tier: string;
  focus: string;
  conditional: boolean;
  query: string;
  aliases: string[];
  careers_url: string;
  ats: AtsConfig | null;
  ats_type?: string | null;
  remote_friendly: boolean;
  batch?: 1 | 2 | 3;
  points?: number | null;
  note?: string;
  linkedin_ids?: string[];
  linkedin_slug?: string | null;
  linkedin_keywords?: string;
}

export interface SkillQueryDef {
  id: string;
  vertical: VerticalId | 'all_verticals';
  set: string;
  label: string;
  keywords: string;
  location: string;
  remote_filter: boolean;
  tool_focus: PriorityToolKey[];
  start_offset?: number;
  batch_slot?: number;
}

export interface NaukriSearchDef {
  id: string;
  vertical: VerticalId | 'all_verticals';
  label: string;
  k: string;
  experience?: number;
  remote: boolean;
}

export interface ManualPlatformDef {
  id: string;
  name: string;
  cadence: string;
  cadence_days: number;
  why: string;
  params: string;
  links: { label: string; url: string }[];
}

export type RemoteBoardKind =
  | 'remotive'
  | 'jobicy'
  | 'himalayas'
  | 'himalayas_india'
  | 'himalayas_worldwide'
  | 'workingnomads'
  | 'remoteok'
  | 'weworkremotely'
  | 'arbeitnow'
  | 'jobspresso'
  | 'realworkfromanywhere'
  | 'nodesk'
  | 'getonboard'
  | 'pythonorg'
  | 'landingjobs'
  | 'hasjob'
  | 'remotefirstjobs'
  | 'fourdayweek'
  | 'workable_india'
  | 'workable_global'
  | 'workable_analytics'
  | 'serper_jobs'
  | 'adzuna'
  | 'jooble';

export interface RemoteBoardSourceDef {
  id: string;
  name: string;
  kind: RemoteBoardKind;
  url: string;
  batch: 1 | 2 | 3;
  queries?: string[];
  description: string;
}

export interface RemoteBoardStatusRecord {
  id: string;
  name: string;
  kind: string;
  batch: number;
  state: string;
  returned: number;
  remote_matched: number;
  seconds: number;
  error?: string;
}

export interface BatchSummaryRecord {
  batch: number;
  total_batches: number;
  state: 'ok' | 'partial' | 'failed';
  started: string;
  finished: string;
  duration_seconds: number;
  employers_assigned: number;
  ats_attempted: number;
  ats_ok: number;
  remote_boards_attempted: number;
  remote_boards_ok: number;
  linkedin_queries_attempted: number;
  linkedin_queries_ok: number;
  observations: number;
}

export interface ScheduleConfig {
  cron_utc: string;
  interval_hours: number;
  label: string;
  runs_utc: string[];
  runs_ist: string[];
  auto_enabled: boolean;
}

export interface ScoringBand {
  label: 'Tier 1' | 'Tier 2' | 'Tier 3';
  min: number;
  range: string;
  meaning: string;
}

export interface ExclusionRule {
  id: string;
  label: string;
  title?: string;
  unless_title?: string;
  unless_top_tier_only?: boolean;
  kept_when?: string;
}

export interface ScoringConfig {
  version: string;
  remote_only: boolean;
  note: string;
  weights: {
    role: number;
    tools: number;
    domain: number;
    employer: number;
    seniority: number;
    remote: number;
    freshness: number;
  };
  tool_priority: PriorityToolConfig[];
  secondary_tools: {
    each: number;
    cap: number;
    terms: Record<string, string>;
  };
  bands: ScoringBand[];
  threshold: number;
  credit_lane?: {
    threshold: number;
    max_age_hours: number;
    /** A credit role older than this must have been seen or verified open within the same span. */
    verify_after_hours: number;
    possible_title_min_hits: number;
    domain: { each: number; cap: number; techniques_cap: number };
  };
  windows: {
    primary_hours: number;
    secondary_hours: number;
    secondary_trigger_below: number;
    verified_single_platform_hours: number;
    retain_days: number;
    max_age_hours?: number;
  };
  role: {
    core: { points: number; label: string; patterns: string[]; cap: number };
    strong: { points: number; label: string; patterns: string[]; cap: number };
    adjacent: {
      points: number;
      label: string;
      boost_points: number;
      boost_core_hits: number;
      patterns: string[];
      cap: number;
      boost_cap: number;
      context_core_hits: number;
      context_title: string;
    };
    weak: { points: number; label: string; patterns: string[]; cap: number };
  };
  domain: {
    core: { each: number; cap: number; terms: Record<string, string> };
    data: { terms: Record<string, string> };
    techniques: { each: number; cap: number; terms: Record<string, string> };
    title_only_scale: number;
  };
  employer: {
    tier_points: Record<string, number>;
    non_target_financial: number;
    non_target_other: number;
    financial_hint: string;
    top_tier_ids: string[];
    tier1_firm_tiers: string[];
  };
  seniority: {
    levels: {
      label: string;
      points: number;
      tier1_points?: number;
      top_tier_points?: number;
      junior?: boolean;
      pattern: string;
      cap: number;
      tier1_cap?: number;
    }[];
    unknown_points: number;
    unknown_cap: number;
    overrides: { pattern: string; level: number }[];
  };
  remote: {
    remote_india_points: number;
    remote_global_points: number;
    remote_regional_points: number;
    remote_pattern: string;
    onsite_only_pattern: string;
    india_pattern: string;
    global_pattern: string;
  };
  freshness: {
    age_points: { max_hours: number; points: number }[];
    unknown_age_points: number;
    applicant_points: { max: number; points: number }[];
    unknown_applicant_points: number;
  };
  exclusions: ExclusionRule[];
  junior_title_cap: number;
}

export interface JobSourceRecord {
  platform: string;
  job_id?: string;
  url: string;
  posted_text?: string;
  posted_at?: string | null;
  posted_earliest?: string | null;
  posted_latest?: string | null;
  precision?: 'hour' | 'day' | 'coarse' | 'updated' | null;
  via: string[];
  reposted?: boolean;
  window_hours?: number;
}

export interface ScoreBreakdown {
  total: number;
  base: number;
  cap: number;
  role: number;
  tools: number;
  domain: number;
  employer: number;
  seniority: number;
  remote: number;
  fresh: number;
  role_class: string;
  seniority_label: string;
  title_only: boolean;
  tool_points: Record<PriorityToolKey, number>;
}

export interface JobMatchedTerms {
  priority_tools: PriorityToolKey[];
  secondary_tools: string[];
  /** Every matched domain term, credit and data/BI. */
  core: string[];
  /** Credit-risk terms only. */
  credit?: string[];
  techniques: string[];
}

export interface RawJobInput {
  id: string;
  title: string;
  company: string;
  company_raw?: string | null;
  location: string;
  locations?: string[];
  cities?: string[];
  role_key?: string;
  alt_ids?: string[];
  original_posted_at?: string | null;
  skill_hits?: string[];
  is_remote_flag?: boolean;
  /** False when only a short RSS/search snippet was available (enables title_only scaling). */
  has_full_jd?: boolean;
  description?: string;
  excerpt?: string;
  desc_chars?: number;
  posted_at?: string | null;
  posted_earliest?: string | null;
  posted_latest?: string | null;
  precision?: 'hour' | 'day' | 'coarse' | 'updated' | null;
  posted_source?: string | null;
  posted_text?: string | null;
  first_seen: string;
  last_seen: string;
  in_latest_scan?: boolean;
  platforms: string[];
  ats_only?: boolean;
  new_to_source?: boolean;
  reposted?: boolean;
  sources: JobSourceRecord[];
  apply_url?: string | null;
  applicants_text?: string | null;
  applicants_n?: number | null;
  badge?: string | null;
  seniority_level?: string | null;
  employment_type?: string | null;
  industries?: string | null;
  closed?: boolean;
  closed_at?: string | null;
  /** Last time the posting itself was fetched and found open. */
  verified_open_at?: string | null;
  /** Came from a remote-worded search or an alert email, so silence about remote work is worth a manual check. */
  remote_hint?: 'remote_search' | 'email_alert' | null;
  /** Set when the employer's own career site marks the role hybrid or onsite. */
  employer_workplace?: 'office' | null;
}

export interface ScoredJobRecord extends RawJobInput {
  /** Set when `excluded` is `verify_remote`. */
  verify_reason?: 'jd_not_loaded' | 'no_remote_wording' | 'email_alert' | 'employer_says_office';
  /** Credit risk and data/BI roles are aged, scored and cut off separately. */
  lane?: 'credit' | 'data';
  role_key: string;
  alt_ids: string[];
  locations: string[];
  cities: string[];
  original_posted_at: string | null;
  reposted: boolean;
  employer_id: string | null;
  category: string | null;
  tier: string | null;
  remote_type: RemoteType;
  remote_label: string;
  is_remote: boolean;
  primary_vertical: VerticalId;
  verticals: VerticalId[];
  score: ScoreBreakdown | null;
  matched: JobMatchedTerms;
  excluded: string | null;
  band: 'Tier 1' | 'Tier 2' | 'Tier 3' | null;
}

export interface PhaseRecord {
  id: string | number;
  name: string;
  state: 'ok' | 'partial' | 'failed' | 'manual' | 'running' | 'skipped';
  started?: string;
  seconds?: number;
  queries?: number;
  completed?: number;
  attempted?: number;
  portals?: number;
  responded?: number;
  unique_roles?: number;
  window_hours?: number;
  reason?: string;
  note?: string;
  descriptions?: { read: number; failed: number; unread: number };
}

export interface QueryStatusRecord {
  id: string;
  kind: 'company' | 'skill';
  label: string;
  vertical?: VerticalId | 'all_verticals';
  set?: string;
  employer_id?: string | null;
  keywords: string;
  location: string;
  mode?: 'company_filter' | 'keyword';
  window_hours: number;
  state: string;
  returned: number;
  pages?: number;
  capped?: boolean;
  remote_filter?: boolean;
  /** True when a rate-limited query was continued from where it stopped. */
  resumed?: boolean;
  /** What ended an unfinished query, e.g. "rate limit". */
  cut_by?: string;
}

export interface AtsStatusRecord {
  name: string;
  type: string;
  state: string;
  returned?: number;
  remote_matched?: number;
  qualified_primary?: number;
  qualified_secondary?: number;
  seconds?: number;
  requests?: number;
  previously_verified?: boolean;
  error?: string;
  /** True when a portal that did not fully answer was tried again at the end of its batch. */
  retried?: boolean;
  /** Last scan in which the portal answered at least one search. */
  last_answered?: string | null;
}

export interface RunHistoryRecord {
  started: string;
  duration_seconds: number;
  trigger: string;
  qualified_primary: number;
  qualified_secondary: number;
  linkedin_ok: number;
  linkedin_queries: number;
  ats_ok: number;
  observations: number;
}

export interface ScanStatus {
  schema: number;
  state: 'complete' | 'running' | 'never_run';
  started: string | null;
  finished: string | null;
  rescored_at?: string | null;
  duration_seconds: number;
  trigger: string;
  secondary_window_used: boolean;
  auto_schedule_enabled: boolean;
  next_auto_run: string | null;
  phases: PhaseRecord[];
  sources: {
    linkedin: {
      queries: number;
      ok: number;
      capped: number;
      throttle_events: number;
      aborted: boolean;
      requests: number;
      state: string;
      details?: { read: number; failed: number; unread: number };
    };
    naukri: {
      state: string;
      reason?: string;
      returned?: number;
    };
    ats: {
      configured: number;
      /** Portals that answered every search. */
      ok: number;
      /** Portals that answered at least one search, in the latest scan and in the last 24 hours. */
      answered?: number;
      answered_24h?: number;
      state: string;
    };
    remote_boards?: {
      configured: number;
      ok: number;
      state: string;
    };
  };
  funnel: {
    observations: number;
    roles_in_archive: number;
    published: number;
    dropped_low_relevance: number;
    excluded_non_remote: number;
    qualified_total: number;
    qualified_credit?: number;
    /** Credit roles listed for a manual remote check; not part of any qualified count. */
    verify_remote?: number;
    qualified_primary: number;
    qualified_secondary: number;
    tier1_primary: number;
    tier2_primary: number;
    tier3_primary: number;
    vertical_counts: Record<VerticalId, number>;
    tool_counts: Record<PriorityToolKey, number>;
  };
  queries: QueryStatusRecord[];
  ats: Record<string, AtsStatusRecord>;
  remote_boards?: Record<string, RemoteBoardStatusRecord>;
  batches?: BatchSummaryRecord[];
  history: RunHistoryRecord[];
  coverage_note: string;
}

export interface SiteConfig {
  categories: Record<string, string>;
  tiers: Record<string, string>;
  verticals: VerticalDefinition[];
  employers: EmployerRecord[];
  scoring: ScoringConfig;
  search: {
    linkedin: {
      company_terms: string[];
      remote_filter_param: string;
      max_pages_company: number;
      max_pages_skill: number;
      skill_queries: SkillQueryDef[];
    };
    ats: {
      search_terms: string[];
      workday_search_terms: string[];
      max_pages: number;
      workday_max_pages: number;
      max_details_per_employer: number;
      workday_max_details: number;
    };
    naukri: {
      skill_searches: NaukriSearchDef[];
    };
    manual_platforms: ManualPlatformDef[];
    remote_boards?: RemoteBoardSourceDef[];
    schedule: ScheduleConfig;
  };
}

export interface BootstrapPayload {
  config: SiteConfig;
  status: ScanStatus;
  jobs: ScoredJobRecord[];
  generated_at: string;
  digest_markdown: string;
}

/**
 * Credit-risk vs data/BI lane rules, shared by the scorer, every source adapter and the dashboard.
 *
 * Credit risk roles are scarce and stay open for weeks; data/BI roles are plentiful and go stale
 * in days. Each lane therefore has its own age limit, domain score and qualifying cut-off.
 */
import type { ScoredJobRecord, ScoringConfig } from './types';

export type JobLane = 'credit' | 'data';

export const DATA_MAX_AGE_HOURS = 168; // 7 days
export const CREDIT_MAX_AGE_HOURS = 1080; // 45 days

/** Titles worth keeping from any source. One copy, so adapters cannot drift apart. */
export const RELEVANT_TITLE_RE =
  /credit|risk|model|quant|ifrs|basel|\becl\b|cecl|ccar|scorecard|lending|\bloans?\b|mortgage|underwrit|collections|delinquen|decisioning|charge-?off|early warning|asset quality|analytics|analyst|data scien|business intelligence|\bbi\b|power ?bi|\bsas\b|\bsql\b|impairment|stress|portfolio|policy|insights|reporting|forecasting|decision scien|data engineer|etl|data warehouse|data platform|big data|pyspark|snowflake|databricks|data architect|statistician|econometric|data & ai|data and ai|data ingestion|fabric data|data migration|head of data|director of data|vp of data|revops|revenue operations|data consultant|database engineer|data governance|data quality|data modeler|data specialist|azure data|gcp data|ml data|ai data|statistical programmer|database administrator|data lead|lead data/i;

/** Titles that are credit risk on their own, with no JD needed. */
const CREDIT_TITLE_RE =
  /\bcredit\b(?! (?:control|note|union member))|\blending\b|\bloans?\b|mortgage|\bifrs ?9|\becl\b|\bcecl\b|\bccar\b|expected credit loss|scorecard|delinquen|charge-?off|loss forecast|impairment|probability of default|counterparty (?:credit|risk)|collections? (?:(?:&|and|recovery|recoveries|risk|portfolio)\s*){0,3}(?:strateg|analytic|model|decision)|underwriting (?:strateg|polic|analytic|model|risk)|portfolio risk|\basset quality\b/i;

/** Titles that are credit risk only when the JD says so ("Risk Analytics Manager", "Underwriting Manager"). */
const CREDIT_POSSIBLE_TITLE_RE =
  /\brisk\b|underwrit|decisioning|decision (?:scien|analytic)|collections|model validation|stress test|\bbasel\b|\birb\b|early warning|portfolio (?:analytic|strateg|monitor|manage)/i;

/** Not credit risk, whatever else the title says. */
const NOT_CREDIT_TITLE_RE =
  /(?:carbon|tax|r&d|academic|college) credits?|credit (?:control|note)|insurance|reinsur|casualty|actuar|\bsoftware\b|full[- ]?stack|\bdevops\b/i;

const OTHER_RISK_TITLE_RE =
  /operational risk|\bop ?risk\b|market risk|fraud|\baml\b|anti[- ]?money|financial crime|\bkyc\b|cyber|security|\bit risk\b|technology risk|liquidity|compliance|\baudit|third[- ]?party|vendor risk|climate|conduct risk|treasury|business continuity|traded risk|clinical|patient|supply chain|project risk|insider/i;

export type CreditTitleKind = 'credit' | 'possible' | 'none';

export function creditTitleKind(title: string): CreditTitleKind {
  const t = title || '';
  if (NOT_CREDIT_TITLE_RE.test(t)) return 'none';
  if (CREDIT_TITLE_RE.test(t)) return 'credit';
  if (CREDIT_POSSIBLE_TITLE_RE.test(t) && !OTHER_RISK_TITLE_RE.test(t)) return 'possible';
  return 'none';
}

/** Final lane once the JD has been scored: ambiguous titles need `min` distinct credit terms. */
export function resolveLane(title: string, creditTermHits: number, cfg?: ScoringConfig): JobLane {
  const kind = creditTitleKind(title);
  if (kind === 'credit') return 'credit';
  return kind === 'possible' && creditTermHits >= (cfg?.credit_lane?.possible_title_min_hits ?? 2) ? 'credit' : 'data';
}

export function laneMaxAgeHours(lane: JobLane, cfg?: ScoringConfig): number {
  return lane === 'credit'
    ? cfg?.credit_lane?.max_age_hours ?? CREDIT_MAX_AGE_HOURS
    : cfg?.windows.max_age_hours ?? DATA_MAX_AGE_HOURS;
}

export function laneThreshold(lane: JobLane, cfg: ScoringConfig): number {
  return lane === 'credit' ? cfg.credit_lane?.threshold ?? cfg.threshold : cfg.threshold;
}

/**
 * Age limit while collecting, before the JD is read. Ambiguous titles get the longer window here;
 * the scorer then applies the exact lane limit.
 */
export function collectMaxAgeHours(title: string, cfg?: ScoringConfig): number {
  return laneMaxAgeHours(creditTitleKind(title) === 'none' ? 'data' : 'credit', cfg);
}

export function isTooOldToCollect(ageHrs: number | null, title: string, cfg?: ScoringConfig): boolean {
  return ageHrs !== null && ageHrs > collectMaxAgeHours(title, cfg);
}

const CREDIT_QUERY_RE =
  /credit|\brisk\b|ifrs|cecl|\becl\b|basel|scorecard|underwrit|lending|loan|collections|loss forecast|model validation|delinquen/i;

/** How far back a keyword search should page: 45 days for credit searches, 7 for the rest. */
export function queryWindowHours(query: string): number {
  return CREDIT_QUERY_RE.test(query) ? CREDIT_MAX_AGE_HOURS : DATA_MAX_AGE_HOURS;
}

/** Shown next to each role in "Credit roles to verify", on the dashboard and in the digest. */
export const VERIFY_REASON_TEXT: Record<NonNullable<ScoredJobRecord['verify_reason']>, string> = {
  jd_not_loaded: 'Job description could not be loaded',
  no_remote_wording: 'Found by a remote search, but the description never says remote',
  email_alert: 'From a job alert email that does not state the work mode',
  employer_says_office: "A job board says remote, but the employer's own site says office or hybrid",
};

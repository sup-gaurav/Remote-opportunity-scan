import type {
  EmployerRecord,
  JobMatchedTerms,
  PriorityToolKey,
  RawJobInput,
  RemoteType,
  ScoredJobRecord,
  ScoringConfig,
  VerticalDefinition,
  VerticalId,
} from './types';
import { DEFAULT_SCORING_CONFIG, EMPLOYERS, VERTICALS } from './config';

export function norm(text: string | null | undefined): string {
  return (text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const COMPANY_SUFFIX_RE =
  /\b(private|pvt|limited|ltd|inc|llc|llp|plc|corp|corporation|india|services|solutions|technologies|global|group|bank|holdings|financial)\b/g;

export function normCompany(name: string | null | undefined): string {
  const cleaned = norm(name).replace(COMPANY_SUFFIX_RE, ' ').replace(/\s+/g, ' ').trim();
  return cleaned || norm(name);
}

export function normTitle(title: string | null | undefined): string {
  return norm(title)
    .replace(/\b(sr|snr)\b/g, 'senior')
    .replace(/\b(jr|jnr)\b/g, 'junior')
    .replace(/\b(vp)\b/g, 'vice president')
    .replace(/\b(avp)\b/g, 'assistant vice president')
    .replace(/\b(remote|wfh|work from home|india|global|pan india)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function stableId(...parts: string[]): string {
  const raw = parts.map((p) => norm(p)).join('|');
  // Deterministic 12-char FNV-1a hex hash (pure JS, works identically in browser & Node)
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + ((h1 >>> 0) & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return ((h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0')).slice(0, 12);
}

export function ageHours(isoStamp: string | null | undefined, nowMs: number = Date.now()): number | null {
  if (!isoStamp) return null;
  const parsed = Date.parse(isoStamp);
  if (Number.isNaN(parsed)) return null;
  return Math.max(0, (nowMs - parsed) / 3_600_000);
}

/**
 * Computes the next scheduled 6-hour run in UTC for cron "30 * /6 * * *" (00:30, 06:30, 12:30 and 18:30 UTC).
 */
export function nextScheduledRunUtc(now: Date = new Date()): Date {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const day = now.getUTCDate();
  const candidates = [
    new Date(Date.UTC(year, month, day, 0, 30, 0)),
    new Date(Date.UTC(year, month, day, 6, 30, 0)),
    new Date(Date.UTC(year, month, day, 12, 30, 0)),
    new Date(Date.UTC(year, month, day, 18, 30, 0)),
    new Date(Date.UTC(year, month, day + 1, 0, 30, 0)),
  ];
  for (const dt of candidates) {
    if (dt.getTime() > now.getTime()) {
      return dt;
    }
  }
  return candidates[candidates.length - 1];
}

export function parseRelativeBounds(text: string | null | undefined): { low: number; high: number; precision: 'hour' | 'day' | 'coarse' } | null {
  const raw = (text || '').toLowerCase().trim();
  if (!raw) return null;
  if (raw.includes('just now') || raw.includes('today') || raw.includes('moments ago')) {
    return { low: 0, high: 6, precision: 'hour' };
  }
  if (raw.includes('yesterday')) {
    return { low: 18, high: 36, precision: 'day' };
  }
  const match = raw.match(/(\d+)\s*\+?\s*(min|minute|hr|hour|day|week|month)/i);
  if (!match) return null;
  const n = Number(match[1]);
  const unit = match[2].toLowerCase();
  if (unit.startsWith('min')) return { low: Math.max(0, (n - 5) / 60), high: (n + 5) / 60, precision: 'hour' };
  if (unit.startsWith('hr') || unit.startsWith('hour')) return { low: Math.max(0, n - 0.5), high: n + 0.5, precision: 'hour' };
  if (unit.startsWith('day')) return { low: Math.max(0, (n - 0.5) * 24), high: (n + 0.5) * 24, precision: 'day' };
  if (unit.startsWith('week')) return { low: n * 168 - 24, high: n * 168 + 72, precision: 'coarse' };
  if (unit.startsWith('month')) return { low: n * 720, high: n * 720 + 240, precision: 'coarse' };
  return null;
}

export function buildLinkedinRemoteUrl(keywords: string, location = 'India', seconds = 86400, companyIds?: string[]): string {
  const params = new URLSearchParams({
    keywords,
    location,
    f_WT: '2', // LinkedIn Remote work-type filter
    f_TPR: `r${seconds}`,
    sortBy: 'DD',
  });
  if (companyIds && companyIds.length > 0) {
    params.set('f_C', companyIds.join(','));
  }
  return `https://www.linkedin.com/jobs/search/?${params.toString()}`;
}

export function buildNaukriRemoteUrl(keyword: string, experience?: number): string {
  const slug = keyword
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  const params = new URLSearchParams({ k: keyword, wfhType: '2', jobAge: '3' });
  if (experience) params.set('experience', String(experience));
  return `https://www.naukri.com/${slug}-jobs?${params.toString()}`;
}

const JOB_ID_QUERY_PARAMS = [
  'gh_jid',
  'jobId',
  'job_id',
  'reqId',
  'requisitionId',
  'jid',
  'vacancyId',
  'postingId',
  'pid',
];

const GENERIC_PORTAL_PATHS = new Set([
  '',
  '/',
  '/careers',
  '/careers.html',
  '/career',
  '/jobs',
  '/jobs.html',
  '/openings',
  '/vacancies',
  '/search',
  '/search-jobs',
  '/external',
  '/external_careers',
  '/careers_external',
  '/searchjobs',
  '/join-us',
  '/work-with-us',
  '/apply',
]);

const SYNTHETIC_SEED_JOB_ID_RE =
  /^(linkedin|greenhouse|workday|oracle|ashby|smartrecruiters|lever)-[0-9a-f]{12}$/i;

/**
 * Validates that a URL points directly to an individual job posting or apply page
 * rather than a generic career-portal homepage or search-results page.
 */
export function isDirectJobUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  const host = parsed.hostname.toLowerCase();
  if (!host) return false;
  const pathname = parsed.pathname || '/';
  const lowPath = pathname.toLowerCase();

  // Reject API endpoints
  if (lowPath.includes('/api/')) return false;

  // LinkedIn: ONLY accept direct job posting view pages
  if (host === 'linkedin.com' || host.endsWith('.linkedin.com')) {
    return /^\/(?:comm\/)?jobs\/view\/\d+\/?$/i.test(pathname);
  }

  // Workday: MUST contain /job/ segment
  if (host.endsWith('.myworkdayjobs.com')) {
    return /\/job\/[^/]+/i.test(pathname);
  }

  // Oracle HCM: MUST contain /job/ segment
  if (host.endsWith('.oraclecloud.com')) {
    return /\/job\/[^/]+/i.test(pathname);
  }

  // Any URL with an explicit job-posting query parameter
  for (const key of JOB_ID_QUERY_PARAMS) {
    const val = parsed.searchParams.get(key);
    if (val && val.trim().length >= 3) {
      return true;
    }
  }

  // Strip optional leading locale segment (e.g. /en/, /en-us/) and trailing slash
  const stripped = lowPath.replace(/^\/[a-z]{2}(?:-[a-z]{2})?(?=\/|$)/i, '').replace(/\/+$/, '') || '/';
  if (GENERIC_PORTAL_PATHS.has(stripped)) return false;

  // Reject generic search/results pages
  if (/^\/jobs\/search\b/i.test(stripped) || /^\/search\b/i.test(stripped)) return false;

  // Accept known specific job/posting URL shapes
  if (
    /\/(?:jobs|job|remote-jobs|posting|postings|positions|position|requisition|requisitions|roles|role|vacancy)\/[^/]+/i.test(
      pathname
    )
  ) {
    return true;
  }

  // Accept UUID path segment or 5+ digit numeric posting ID segment
  if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(pathname)) {
    return true;
  }
  if (/\/\d{5,}(?:[/?#]|$)/.test(pathname)) {
    return true;
  }

  // Accept SmartRecruiters direct posting paths (jobs.smartrecruiters.com/Company/ID)
  if (host === 'jobs.smartrecruiters.com' && /^\/[^/]+\/[^/]+/.test(pathname)) {
    return true;
  }

  // Accept Landing.jobs direct posting paths (landing.jobs/at/company/role-slug)
  if (host === 'landing.jobs' && /^\/at\/[^/]+\/[^/]+/i.test(pathname)) {
    return true;
  }

  // Accept HasJob direct posting paths (hasjob.co/company/shortid)
  if (host === 'hasjob.co' && /^\/[^/]+\/[a-z0-9]{4,}\/?$/i.test(pathname)) {
    return true;
  }

  return false;
}

/**
 * Resolves the best verified direct job apply/posting URL for a job record.
 * Prefers direct external/ATS apply URLs over LinkedIn view URLs when both exist.
 */
export function resolveDirectApplyUrl(job: {
  apply_url?: string | null;
  sources?: Array<{ url?: string; platform?: string }>;
}): string | null {
  const isLinkedinView = (u: string) => /(?:^|\.)linkedin\.com\/(?:comm\/)?jobs\/view\/\d+/i.test(u);

  const candidates: string[] = [];
  if (job.apply_url && isDirectJobUrl(job.apply_url)) {
    candidates.push(job.apply_url.trim());
  }
  for (const src of job.sources || []) {
    if (src?.url && isDirectJobUrl(src.url)) {
      candidates.push(src.url.trim());
    }
  }
  if (candidates.length === 0) return null;

  const nonLinkedin = candidates.find((u) => !isLinkedinView(u));
  return nonLinkedin || candidates[0];
}

/**
 * Identifies legacy synthetic demo seed jobs or jobs lacking any valid direct posting URL.
 */
export function isSyntheticSeedJob(job: RawJobInput): boolean {
  for (const src of job.sources || []) {
    if (src?.job_id && SYNTHETIC_SEED_JOB_ID_RE.test(src.job_id)) {
      return true;
    }
    if (src?.url && /linkedin\.com\/jobs\/search\//i.test(src.url)) {
      return true;
    }
  }
  return !resolveDirectApplyUrl(job);
}

function rx(pattern: string): RegExp {
  return new RegExp(pattern, 'i');
}

const HEAD_NON_REMOTE_RE =
  /\bhybrid\b|\bon[- ]?site\b|\bin[- ]?office\b|\bin[- ]?person\b|\bwfo\b|\boffice[- ]based\b|\bon[- ]?premise\b/i;

const NEGATIVE_REMOTE_RE =
  /\b(?:not\s+(?:a\s+)?remote(?:-only)?|no\s+remote|non[- ]?remote|remote\s+(?:work\s+)?(?:is\s+)?not\s+(?:available|offered|eligible|permitted|an\s+option))\b/gi;

const WFH_PERK_BOILERPLATE_RE =
  /\b(?:work(?:ing)?\s+from\s+home|wfh)\s+(?:equipment|stipend|allowance|reimbursement|budget|setup|kit)\b/gi;

const HEAD_REMOTE_RE =
  /\bremote\b|\bwork(?:ing)?\s+from\s+home\b|\bwfh\b|\bwork(?:ing)?\s+from\s+anywhere\b|\bwfa\b|\btelecommut(?:e|ing)?\b/i;

const DEFAULT_ONSITE_RE = rx(DEFAULT_SCORING_CONFIG.remote.onsite_only_pattern);
const DEFAULT_REMOTE_RE = rx(DEFAULT_SCORING_CONFIG.remote.remote_pattern);

/**
 * Returns true if the job title, location, or full description contains any
 * hybrid, on-site, in-office, or in-person work-arrangement disqualifier.
 */
export function hasHybridOrOnsiteSignal(
  title: string,
  location: string,
  description: string,
  onsiteRe: RegExp = DEFAULT_ONSITE_RE
): boolean {
  const head = `${title || ''} ${location || ''}`;
  if (HEAD_NON_REMOTE_RE.test(head)) return true;
  return onsiteRe.test(`${head}\n${description || ''}`);
}

/**
 * Returns true if the job title, location, or description contains a genuine
 * positive remote-work signal after stripping negative remote disclaimers.
 */
export function hasPositiveRemoteSignal(
  title: string,
  location: string,
  description: string,
  remoteRe: RegExp = DEFAULT_REMOTE_RE
): boolean {
  const cleanHead = `${title || ''} ${location || ''}`
    .replace(NEGATIVE_REMOTE_RE, ' ')
    .replace(WFH_PERK_BOILERPLATE_RE, ' ');
  if (HEAD_REMOTE_RE.test(cleanHead)) return true;
  const cleanFull = `${cleanHead}\n${description || ''}`
    .replace(NEGATIVE_REMOTE_RE, ' ')
    .replace(WFH_PERK_BOILERPLATE_RE, ' ');
  return remoteRe.test(cleanFull);
}

const INDIA_LOC_RE =
  /\bindia\b|pan[- ]?india|mumbai|bengaluru|bangalore|pune|gurugram|gurgaon|hyderabad|chennai|noida|delhi|kolkata|ahmedabad|ist\s+timezone/i;

const GLOBAL_LOC_RE =
  /\bworldwide\b|\bglobal\b|\banywhere\b|\bwork(?:ing)?\s+from\s+anywhere\b|\binternational\b|\bapac\b/i;

const FOREIGN_LOC_RE =
  /\bunited\s+states\b|\busa\b|\bu\.s\.a?\b|(?:,\s*|\(\s*|\bremote[ ,·/|-]+)us\b|\bunited\s+kingdom\b|\buk\b|\bu\.k\.|\bcanada\b|\baustralia\b|\bnew\s+zealand\b|\bgermany\b|\bfrance\b|\bnetherlands\b|\bspain\b|\bitaly\b|\bpoland\b|\bbrazil\b|\bmexico\b|\bargentina\b|\bcolombia\b|\bperu\b|\blatam\b|\beurope\b|\beu\b|\bemea\b|\bphilippines\b|\bsingapore\b|\bindonesia\b|\bjapan\b|\bireland\b|\bswitzerland\b|\bportugal\b|\bsweden\b|\bnorway\b|\bdenmark\b|\bbelgium\b|\baustria\b|\blatvia\b|\blithuania\b|\bestonia\b|\bgreece\b|\balbania\b|\bukraine\b|\bsouth\s+africa\b|\buae\b|\bdubai\b|\bnorth\s+america\b|\bbay\s+area\b|\blondon\b|\bnew\s+york\b|\bsydney\b|\bvancouver\b|\btoronto\b|,\s*(?:AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY|DC)\b/i;

const FOREIGN_JD_LOCK_RE =
  /\b(?:must|need\s+to|required\s+to)\s+(?:be\s+)?(?:located|reside|live|based)\s+in\s+(?:the\s+)?(?:us|u\.s\.|usa|united\s+states|uk|u\.k\.|united\s+kingdom|canada|europe|eu|australia|germany|brazil|france|spain)\b|\b(?:authorized|eligible)\s+to\s+work\s+in\s+(?:the\s+)?(?:us|u\.s\.|usa|united\s+states|uk|u\.k\.|united\s+kingdom|canada|australia)\b|\bright\s+to\s+work\s+in\s+(?:the\s+)?(?:uk|u\.k\.|united\s+kingdom|eu|europe|australia|canada)\b|\b(?:us|u\.s\.|united\s+states|uk|u\.k\.|canada)[- ]only\b|\bremote\s+(?:within|in|across|only\s+in)\s+(?:the\s+)?(?:us|u\.s\.|usa|united\s+states|uk|u\.k\.|united\s+kingdom|canada|north\s+america|europe|eu|latam|australia|germany)\b|\b(?:us|u\.s\.)\s+citizens?\s+(?:or|and)\s+(?:green\s+card|permanent\s+resident)\b|remoto\s+desde\s+(?:sudam[eé]rica|latinoam[eé]rica|am[eé]rica\s+latina|chile|colombia|m[eé]xico|argentina|per[uú]|brasil)/i;

const SENIOR_8YR_JD_RE =
  /\b(?:7|8|9|10|11|12)\s*\+\s*years\b|\b(?:8|9|10)\s*(?:to|-|–)\s*(?:1[0-5])\s*years\b/i;

const JUNIOR_ONLY_JD_RE =
  /\b(?:0\s*[-–]\s*[23]|1\s*[-–]\s*[23])\s*years\b|\bfresh(?:er|\s+graduate)\b/i;

const SENIOR_TITLE_GUARD_RE =
  /senior|\bsr\.?\b|lead|manager|director|\bvp\b|\bavp\b|principal|head|staff|chief/i;

/**
 * Returns true if the job is restricted to a non-India country or region
 * (e.g. US-only, UK-only, Canada-only, EU-only, Australia-only, or foreign city remote).
 * India Remote and unrestricted Global / Work-From-Anywhere roles return false.
 */
export function hasNonIndiaGeoRestriction(
  title: string,
  location: string,
  description: string
): boolean {
  const head = `${title || ''} ${location || ''}`;
  if (INDIA_LOC_RE.test(head)) return false;

  if (FOREIGN_LOC_RE.test(head) && !GLOBAL_LOC_RE.test(head)) {
    return true;
  }

  const desc = description || '';
  if (
    desc &&
    FOREIGN_JD_LOCK_RE.test(desc) &&
    !/\b(?:anywhere\s+in\s+the\s+world|worldwide|india)\b/i.test(desc)
  ) {
    return true;
  }

  return false;
}

export class RemoteCreditRiskScorer {
  private cfg: ScoringConfig;
  private verticals: VerticalDefinition[];
  private singleEmp: Map<string, EmployerRecord> = new Map();
  private multiEmp: { re: RegExp; emp: EmployerRecord }[] = [];
  private roleClasses: { name: 'core' | 'strong' | 'adjacent' | 'weak'; patterns: RegExp[] }[];
  private priorityToolMatchers: { key: PriorityToolKey; points: number; re: RegExp }[];
  private secondaryToolMatchers: { label: string; re: RegExp }[];
  private domainCoreMatchers: { label: string; re: RegExp }[];
  private domainTechMatchers: { label: string; re: RegExp }[];
  private verticalMatchers: { id: VerticalId; patterns: RegExp[] }[];
  private levelMatchers: { level: ScoringConfig['seniority']['levels'][number]; re: RegExp }[];
  private overrideMatchers: { re: RegExp; levelIndex: number }[];
  private exclusionMatchers: { rule: ScoringConfig['exclusions'][number]; titleRe: RegExp; unlessRe: RegExp | null }[];
  private remoteRe: RegExp;
  private onsiteRe: RegExp;
  private indiaRe: RegExp;
  private globalRe: RegExp;
  private finRe: RegExp;
  private topTierIds: Set<string>;
  private tier1Tiers: Set<string>;

  constructor(cfg: ScoringConfig, employers: EmployerRecord[] = EMPLOYERS, verticals: VerticalDefinition[] = VERTICALS) {
    this.cfg = cfg;
    this.verticals = verticals;

    for (const emp of employers) {
      for (const alias of emp.aliases) {
        const key = norm(alias);
        if (!key) continue;
        if (key.includes(' ')) {
          const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          this.multiEmp.push({ re: new RegExp(`\\b${escaped}\\b`, 'i'), emp });
        } else {
          this.singleEmp.set(key, emp);
        }
      }
    }

    this.roleClasses = (['core', 'strong', 'adjacent', 'weak'] as const).map((name) => ({
      name,
      patterns: cfg.role[name].patterns.map(rx),
    }));

    this.priorityToolMatchers = cfg.tool_priority.map((t) => ({
      key: t.key,
      points: t.points,
      re: rx(t.pattern),
    }));

    this.secondaryToolMatchers = Object.entries(cfg.secondary_tools.terms).map(([label, pat]) => ({
      label,
      re: rx(pat),
    }));

    this.domainCoreMatchers = Object.entries(cfg.domain.core.terms).map(([label, pat]) => ({
      label,
      re: rx(pat),
    }));

    this.domainTechMatchers = Object.entries(cfg.domain.techniques.terms).map(([label, pat]) => ({
      label,
      re: rx(pat),
    }));

    this.verticalMatchers = verticals.map((v) => ({
      id: v.id,
      patterns: v.patterns.map(rx),
    }));

    this.levelMatchers = cfg.seniority.levels.map((level) => ({
      level,
      re: rx(level.pattern),
    }));

    this.overrideMatchers = cfg.seniority.overrides.map((o) => ({
      re: rx(o.pattern),
      levelIndex: o.level,
    }));

    this.exclusionMatchers = cfg.exclusions
      .filter((x) => Boolean(x.title))
      .map((rule) => ({
        rule,
        titleRe: rx(rule.title!),
        unlessRe: rule.unless_title ? rx(rule.unless_title) : null,
      }));

    this.remoteRe = rx(cfg.remote.remote_pattern);
    this.onsiteRe = rx(cfg.remote.onsite_only_pattern);
    this.indiaRe = rx(cfg.remote.india_pattern);
    this.globalRe = rx(cfg.remote.global_pattern);
    this.finRe = rx(cfg.employer.financial_hint);
    this.topTierIds = new Set(cfg.employer.top_tier_ids);
    this.tier1Tiers = new Set(cfg.employer.tier1_firm_tiers);
  }

  matchEmployer(company: string): EmployerRecord | null {
    const full = norm(company);
    if (!full) return null;
    const direct = this.singleEmp.get(full) || this.singleEmp.get(normCompany(company));
    if (direct) return direct;
    for (const item of this.multiEmp) {
      if (item.re.test(full)) return item.emp;
    }
    return null;
  }

  classifyRemote(
    location: string,
    title: string,
    description: string,
    isRemoteFlag = false
  ): { remote_type: RemoteType; remote_label: string; is_remote: boolean; geo_restricted: boolean; points: number } {
    const loc = location || '';
    const desc = description || '';
    const head = `${title} ${loc}`;

    // 1. Ironclad disqualifier: ANY hybrid/onsite/in-office signal in title, location,
    //    or full JD body immediately disqualifies the role (isRemoteFlag NEVER overrides it).
    if (hasHybridOrOnsiteSignal(title, loc, desc, this.onsiteRe)) {
      return {
        remote_type: 'onsite_or_hybrid',
        remote_label: loc.trim() || 'Onsite / Hybrid',
        is_remote: false,
        geo_restricted: false,
        points: 0,
      };
    }

    // 2. Positive proof: require either a verified native remote flag or an explicit
    //    positive remote-work signal after stripping negative disclaimers & WFH perks.
    const hasRemoteSignal = Boolean(isRemoteFlag) || hasPositiveRemoteSignal(title, loc, desc, this.remoteRe);
    if (!hasRemoteSignal) {
      return {
        remote_type: 'onsite_or_hybrid',
        remote_label: loc.trim() || 'Onsite / Hybrid',
        is_remote: false,
        geo_restricted: false,
        points: 0,
      };
    }

    // 3. Strict India-Remote OR True Global / Work-From-Anywhere gate:
    //    reject US-only, UK-only, Canada-only, EU-only, Australia-only, or foreign-city remote roles.
    if (hasNonIndiaGeoRestriction(title, loc, desc)) {
      return {
        remote_type: 'remote_regional',
        remote_label: loc.trim() || 'Country-Restricted Remote',
        is_remote: false,
        geo_restricted: true,
        points: 0,
      };
    }

    if (
      INDIA_LOC_RE.test(head) ||
      this.indiaRe.test(head) ||
      /\b(?:remote.{0,20}india|india.{0,20}remote|anywhere\s+in\s+india|pan[- ]?india|ist\s+timezone|work\s+from\s+home.{0,20}india)\b/i.test(
        desc
      )
    ) {
      return {
        remote_type: 'remote_india',
        remote_label: 'Remote · India',
        is_remote: true,
        geo_restricted: false,
        points: this.cfg.remote.remote_india_points,
      };
    }

    const strippedLoc = loc.replace(/^\s*remote\s*[·|/\-,]\s*/i, '').trim();
    if (
      !strippedLoc ||
      GLOBAL_LOC_RE.test(head) ||
      /^(?:remote|work\s+from\s+home|wfh|work\s+from\s+anywhere|wfa|telecommute|unspecified)$/i.test(strippedLoc) ||
      /\b(?:work\s+from\s+anywhere|remote[- ]anywhere|anywhere\s+in\s+the\s+world|worldwide\s+remote|global\s+remote|fully\s+remote\s+worldwide)\b/i.test(
        desc
      )
    ) {
      return {
        remote_type: 'remote_global',
        remote_label: 'Remote · Worldwide',
        is_remote: true,
        geo_restricted: false,
        points: this.cfg.remote.remote_global_points,
      };
    }

    return {
      remote_type: 'remote_regional',
      remote_label: loc.trim() || 'Country-Restricted Remote',
      is_remote: false,
      geo_restricted: true,
      points: 0,
    };
  }

  classifyVerticals(title: string, description: string): { primary: VerticalId; verticals: VerticalId[] } {
    const scored: { id: VerticalId; weight: number }[] = [];
    const titleLow = title || '';
    const descLow = description || '';

    for (const vm of this.verticalMatchers) {
      let score = 0;
      for (const pat of vm.patterns) {
        if (pat.test(titleLow)) score += 3;
        if (pat.test(descLow)) score += 1;
      }
      if (score > 0) {
        scored.push({ id: vm.id, weight: score });
      }
    }

    scored.sort((a, b) => b.weight - a.weight);
    if (scored.length === 0) {
      return { primary: 'portfolio_strategy', verticals: ['portfolio_strategy'] };
    }
    const primary = scored[0].id;
    const secondary = scored.filter((s) => s.weight >= Math.max(2, scored[0].weight * 0.45)).map((s) => s.id);
    return {
      primary,
      verticals: secondary.length > 0 ? secondary : [primary],
    };
  }

  roleFit(title: string): { cls: 'core' | 'strong' | 'adjacent' | 'weak' | null } {
    const raw = (title || '').toLowerCase();
    const cleaned = norm(title);
    for (const rc of this.roleClasses) {
      if (rc.patterns.some((p) => p.test(raw) || p.test(cleaned))) {
        return { cls: rc.name };
      }
    }
    return { cls: null };
  }

  extractToolsAndDomain(text: string): {
    toolPoints: number;
    toolPointsByKey: Record<PriorityToolKey, number>;
    domainPoints: number;
    matched: JobMatchedTerms;
  } {
    const toolPointsByKey: Record<PriorityToolKey, number> = {
      SAS: 0,
      SQL: 0,
      Python: 0,
      Excel: 0,
      'Power BI': 0,
      AWS: 0,
    };
    const priorityTools: PriorityToolKey[] = [];
    let primarySum = 0;

    for (const tm of this.priorityToolMatchers) {
      if (tm.re.test(text)) {
        priorityTools.push(tm.key);
        toolPointsByKey[tm.key] = tm.points;
        primarySum += tm.points;
      }
    }

    const secondaryTools = this.secondaryToolMatchers.filter((st) => st.re.test(text)).map((st) => st.label);
    const secondaryPts = Math.min(this.cfg.secondary_tools.cap, secondaryTools.length * this.cfg.secondary_tools.each);

    // Primary tools always take strict priority; secondary tools fill up remaining room up to tools weight cap
    const toolPoints = Math.min(this.cfg.weights.tools, primarySum + Math.min(secondaryPts, Math.max(0, this.cfg.weights.tools - primarySum)));

    const coreHits = this.domainCoreMatchers.filter((dc) => dc.re.test(text)).map((dc) => dc.label);
    const techHits = this.domainTechMatchers.filter((dt) => dt.re.test(text)).map((dt) => dt.label);

    const corePts = Math.min(this.cfg.domain.core.cap, coreHits.length * this.cfg.domain.core.each);
    const techPts = Math.min(this.cfg.domain.techniques.cap, Math.round(techHits.length * this.cfg.domain.techniques.each));
    const domainPoints = Math.min(this.cfg.weights.domain, corePts + techPts);

    return {
      toolPoints,
      toolPointsByKey,
      domainPoints,
      matched: {
        priority_tools: priorityTools,
        secondary_tools: secondaryTools,
        core: coreHits,
        techniques: techHits,
      },
    };
  }

  classifySeniority(title: string) {
    const low = (title || '').toLowerCase();
    for (const ov of this.overrideMatchers) {
      if (ov.re.test(low)) {
        return this.cfg.seniority.levels[ov.levelIndex];
      }
    }
    for (const item of this.levelMatchers) {
      if (item.re.test(low)) {
        return item.level;
      }
    }
    return null;
  }

  freshnessPoints(ageHrs: number | null, applicants: number | null | undefined): number {
    const f = this.cfg.freshness;
    let pts = f.unknown_age_points;
    if (ageHrs !== null) {
      const bucket = f.age_points.find((b) => ageHrs <= b.max_hours);
      pts = bucket ? bucket.points : 0;
    }
    let bonus = f.unknown_applicant_points;
    if (typeof applicants === 'number') {
      const ab = f.applicant_points.find((b) => applicants <= b.max);
      bonus = ab ? ab.points : 0;
    }
    return Math.min(this.cfg.weights.freshness, pts + bonus);
  }

  titleExclusion(title: string, emp: EmployerRecord | null): string | null {
    const low = (title || '').toLowerCase();
    for (const item of this.exclusionMatchers) {
      if (!item.titleRe.test(low)) continue;
      if (item.unlessRe && item.unlessRe.test(low)) {
        if (item.rule.unless_top_tier_only && !(emp && this.topTierIds.has(emp.id))) {
          return item.rule.id;
        }
        continue;
      }
      return item.rule.id;
    }
    return null;
  }

  band(total: number): 'Tier 1' | 'Tier 2' | 'Tier 3' | null {
    for (const b of this.cfg.bands) {
      if (total >= b.min) return b.label;
    }
    return null;
  }

  score(job: RawJobInput, nowMs: number = Date.now()): ScoredJobRecord {
    const emp = this.matchEmployer(job.company);
    const title = job.title || '';
    const desc = job.description || job.excerpt || '';
    const remoteInfo = this.classifyRemote(job.location, title, desc, Boolean(job.is_remote_flag));
    const verticalInfo = this.classifyVerticals(title, desc);
    const { cls } = this.roleFit(title);

    const combinedText = `${title}\n${desc}`;
    const extracted = this.extractToolsAndDomain(combinedText);
    const coreHits = extracted.matched.core.length;
    const read = desc.length >= 120;

    if (!cls) {
      return {
        ...job,
        employer_id: emp?.id ?? null,
        category: emp?.category ?? null,
        tier: emp?.tier ?? null,
        remote_type: remoteInfo.remote_type,
        remote_label: remoteInfo.remote_label,
        is_remote: remoteInfo.is_remote,
        primary_vertical: verticalInfo.primary,
        verticals: verticalInfo.verticals,
        score: null,
        matched: extracted.matched,
        excluded: 'irrelevant',
        band: null,
      };
    }

    const roleCfg = this.cfg.role[cls];
    let rolePts = roleCfg.points;
    let cap = roleCfg.cap;

    if (cls === 'adjacent' && coreHits >= this.cfg.role.adjacent.boost_core_hits) {
      rolePts = this.cfg.role.adjacent.boost_points;
      cap = this.cfg.role.adjacent.boost_cap;
    }

    const titleOnly = !read;
    let domainPts = extracted.domainPoints;
    if (titleOnly) {
      domainPts = Math.round(
        this.cfg.weights.domain * this.cfg.domain.title_only_scale * (rolePts / this.cfg.weights.role)
      );
    }

    let empPts: number;
    if (emp) {
      empPts = emp.points ?? this.cfg.employer.tier_points[emp.tier] ?? 9;
    } else {
      empPts = this.finRe.test(`${job.company} ${job.industries || ''}`)
        ? this.cfg.employer.non_target_financial
        : this.cfg.employer.non_target_other;
    }

    const level = this.classifySeniority(title);
    const isTopTier = Boolean(emp && this.topTierIds.has(emp.id));
    const isTier1Firm = Boolean(emp && (this.tier1Tiers.has(emp.tier) || isTopTier));
    let senPts = this.cfg.seniority.unknown_points;
    let senLabel = 'Mid / Senior';
    let senCap = this.cfg.seniority.unknown_cap;

    if (level) {
      senPts = level.points;
      senLabel = level.label;
      senCap = level.cap;
      if (isTier1Firm && level.tier1_points !== undefined) {
        senPts = level.tier1_points;
        senCap = level.tier1_cap ?? senCap;
      }
      if (isTopTier && level.top_tier_points !== undefined) {
        senPts = level.top_tier_points;
      }
    }

    // 8+ yrs seniority boost when JD explicitly targets experienced hires (7-12+ yrs)
    if (SENIOR_8YR_JD_RE.test(desc) && senPts < 8) {
      senPts = 8;
      senCap = 100;
      senLabel = level ? level.label : '8+ Yrs Senior / Lead';
    }

    cap = Math.min(cap, senCap);
    if (/\bjunior\b|\bjr\b/i.test(title)) {
      cap = Math.min(cap, this.cfg.junior_title_cap);
    }

    const age = ageHours(job.posted_at, nowMs);
    const freshPts = this.freshnessPoints(age, job.applicants_n);
    const base = rolePts + extracted.toolPoints + domainPts + empPts + senPts + remoteInfo.points;
    const total = Math.min(cap, Math.round(base + freshPts));

    let excluded: string | null = null;
    const directUrl = resolveDirectApplyUrl(job);
    if (!directUrl) {
      excluded = 'no_direct_apply_url';
    }
    if (!excluded && this.cfg.remote_only && !remoteInfo.is_remote) {
      excluded = remoteInfo.geo_restricted ? 'geo_restricted' : 'non_remote';
    }
    const maxAgeHours = this.cfg.windows.max_age_hours ?? 168;
    if (!excluded && age !== null && age > maxAgeHours) {
      excluded = 'stale_posting';
    }
    if (!excluded) {
      excluded = this.titleExclusion(title, emp);
    }
    // Filter out early-career (0-2 / 1-3 yr) JDs when title is not Senior/Lead/Manager/VP/Director
    if (
      !excluded &&
      !SENIOR_TITLE_GUARD_RE.test(title) &&
      JUNIOR_ONLY_JD_RE.test(desc) &&
      !SENIOR_8YR_JD_RE.test(desc) &&
      !/\b[56]\s*\+\s*years\b/i.test(desc)
    ) {
      excluded = 'junior';
    }
    if (
      !excluded &&
      cls === 'adjacent' &&
      read &&
      coreHits < this.cfg.role.adjacent.context_core_hits &&
      extracted.matched.priority_tools.length < 2 &&
      !rx(this.cfg.role.adjacent.context_title).test(title)
    ) {
      excluded = 'no_credit_context';
    }
    if (!excluded && total < this.cfg.threshold) {
      excluded = 'below_threshold';
    }

    return {
      ...job,
      apply_url: directUrl,
      employer_id: emp?.id ?? null,
      category: emp?.category ?? null,
      tier: emp?.tier ?? null,
      remote_type: remoteInfo.remote_type,
      remote_label: remoteInfo.remote_label,
      is_remote: remoteInfo.is_remote,
      primary_vertical: verticalInfo.primary,
      verticals: verticalInfo.verticals,
      score: {
        total,
        base: Math.round(base),
        cap,
        role: rolePts,
        tools: extracted.toolPoints,
        domain: domainPts,
        employer: empPts,
        seniority: senPts,
        remote: remoteInfo.points,
        fresh: freshPts,
        role_class:
          roleCfg.label + (cls === 'adjacent' && rolePts > roleCfg.points ? ' (credit analytics in JD)' : ''),
        seniority_label: senLabel,
        title_only: titleOnly,
        tool_points: extracted.toolPointsByKey,
      },
      matched: extracted.matched,
      excluded,
      band: excluded ? null : this.band(total),
    };
  }
}

export function evaluateLiveJob(
  job: ScoredJobRecord,
  cfg: ScoringConfig,
  nowMs: number = Date.now()
): { age_hours: number | null; live_fresh: number; live_total: number; live_band: 'Tier 1' | 'Tier 2' | 'Tier 3' | null; live_excluded: string | null } {
  const age = ageHours(job.posted_at, nowMs);
  if (!job.score) {
    return { age_hours: age, live_fresh: 0, live_total: 0, live_band: null, live_excluded: job.excluded };
  }
  const f = cfg.freshness;
  let agePts = f.unknown_age_points;
  if (age !== null) {
    const b = f.age_points.find((x) => age <= x.max_hours);
    agePts = b ? b.points : 0;
  }
  let appPts = f.unknown_applicant_points;
  if (typeof job.applicants_n === 'number') {
    const ab = f.applicant_points.find((x) => job.applicants_n! <= x.max);
    appPts = ab ? ab.points : 0;
  }
  const liveFresh = Math.min(cfg.weights.freshness, agePts + appPts);
  const liveTotal = Math.min(job.score.cap, job.score.base + liveFresh);
  let liveExcluded = job.excluded;
  const maxAgeHours = cfg.windows.max_age_hours ?? 168;
  if (age !== null && age > maxAgeHours && (!liveExcluded || liveExcluded === 'below_threshold')) {
    liveExcluded = 'stale_posting';
  } else if (liveExcluded === 'stale_posting' && (age === null || age <= maxAgeHours)) {
    liveExcluded = liveTotal >= cfg.threshold ? null : 'below_threshold';
  }
  if (liveExcluded === 'below_threshold' && liveTotal >= cfg.threshold) {
    liveExcluded = null;
  } else if (!liveExcluded && liveTotal < cfg.threshold) {
    liveExcluded = 'below_threshold';
  }
  const liveBand = liveExcluded
    ? null
    : cfg.bands.find((b) => liveTotal >= b.min)?.label ?? null;

  return {
    age_hours: age,
    live_fresh: liveFresh,
    live_total: liveTotal,
    live_band: liveBand,
    live_excluded: liveExcluded,
  };
}

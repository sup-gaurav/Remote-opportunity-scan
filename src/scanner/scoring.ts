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
import { type JobLane, creditTitleKind, laneMaxAgeHours, laneThreshold, resolveLane } from './lanes';

export function norm(text: string | null | undefined): string {
  return (text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '-',
  mdash: '-',
  lsquo: "'",
  rsquo: "'",
  ldquo: '"',
  rdquo: '"',
  hellip: '...',
  bull: ' ',
  middot: '·',
};

/**
 * Decodes common named and numeric HTML entities cleanly so titles like
 * "Director, Data &amp; Analytics" match keyword patterns accurately.
 */
export function decodeHtmlEntities(text: string | null | undefined): string {
  if (!text) return '';
  const decoded = text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (full, ent: string) => {
    const low = ent.toLowerCase();
    if (low in NAMED_HTML_ENTITIES) return NAMED_HTML_ENTITIES[low];
    if (low.startsWith('#x')) {
      const code = parseInt(low.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    if (low.startsWith('#')) {
      const code = parseInt(low.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    return full;
  });
  return decoded
    .replace(/[\u{1D400}-\u{1D7FF}\uFF01-\uFF5E]/gu, (ch) => ch.normalize('NFKD'))
    .replace(/\u00a0/g, ' ');
}

/**
 * Inserts spaces where HTML block/break/table tags appear so stripping markup
 * never smashes adjacent words together (e.g. "QualificationsAWS", "Location100% Remote").
 */
export function separateHtmlBlockTags(html: string | null | undefined): string {
  if (!html) return '';
  return html.replace(
    /<\/?(?:p|div|li|br|h[1-6]|tr|td|th|section|article|header|footer|ul|ol|dd|dt|blockquote|hr)\b[^>]*>/gi,
    ' '
  );
}

const COMPANY_SUFFIX_RE =
  /\b(private|pvt|limited|ltd|inc|llc|llp|plc|corp|corporation|india|services|solutions|technologies|global|group|bank|holdings|financial)\b/g;

export function normCompany(name: string | null | undefined): string {
  const withoutCohort = (name || '').replace(/\(\s*yc\s+[swfx]\d{2}\s*\)/gi, ' ');
  const cleaned = norm(withoutCohort).replace(COMPANY_SUFFIX_RE, ' ').replace(/\s+/g, ' ').trim();
  return cleaned || norm(withoutCohort);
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
 * Computes the next scheduled 4-hour odd-time run in UTC for cron "17 1,5,9,13,17,21 * * *"
 * (01:17, 05:17, 09:17, 13:17, 17:17 and 21:17 UTC).
 */
export function nextScheduledRunUtc(now: Date = new Date()): Date {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const day = now.getUTCDate();
  const runHours = [1, 5, 9, 13, 17, 21];
  for (const h of runHours) {
    const dt = new Date(Date.UTC(year, month, day, h, 17, 0));
    if (dt.getTime() > now.getTime()) {
      return dt;
    }
  }
  return new Date(Date.UTC(year, month, day + 1, 1, 17, 0));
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
  'jk',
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

  // Accept Naukri, iimjobs and hirist postings (naukri.com/job-listings-…-id, iimjobs.com/j/slug-id)
  if (host === 'www.naukri.com' && /\/job-listings-[\w-]*\d{6,}\/?$/i.test(pathname)) return true;
  if (/^www\.(?:iimjobs|hirist)\.(?:com|tech)$/.test(host) && /^\/j\/[\w-]*\d{5,}\/?$/i.test(pathname)) return true;

  // Accept HasJob direct posting paths (hasjob.co/company/shortid)
  if (host === 'hasjob.co' && /^\/[^/]+\/[a-z0-9]{4,}\/?$/i.test(pathname)) {
    return true;
  }

  // Accept 4dayweek.io direct remote job posting paths
  if ((host === '4dayweek.io' || host.endsWith('.4dayweek.io')) && /^\/remote-job\/[^/]+/i.test(pathname)) {
    return true;
  }

  // Accept Workable public job posting view paths (jobs.workable.com/view/<token>/<slug>)
  if (host === 'jobs.workable.com' && /^\/view\/[^/]+/i.test(pathname)) {
    return true;
  }

  // Accept Workable Direct company board posting paths (apply.workable.com/<slug>/j/<shortcode>/)
  if (host === 'apply.workable.com' && /^\/[^/]+\/j\/[a-z0-9]{4,}\/?$/i.test(pathname)) {
    return true;
  }

  // Accept BambooHR direct posting paths (<slug>.bamboohr.com/careers/<id>)
  if (host.endsWith('.bamboohr.com') && /^\/careers\/\d+\/?$/i.test(pathname)) {
    return true;
  }

  // Accept Instahyre direct posting paths (www.instahyre.com/job-<id>-<slug>/)
  if ((host === 'www.instahyre.com' || host === 'instahyre.com') && /^\/job-\d+-[\w-]+\/?$/i.test(pathname)) {
    return true;
  }

  // Accept eFinancialCareers direct posting paths (www.efinancialcareers.com/jobs-<slug>.id<id>)
  if ((host === 'www.efinancialcareers.com' || host === 'efinancialcareers.com') && /^\/jobs-[\w-]+\.id\d{5,}\/?$/i.test(pathname)) {
    return true;
  }

  return false;
}

const TRACKING_QUERY_PARAMS = new Set([
  'trk',
  'refid',
  'trackingid',
  'position',
  'pagenum',
  'currentpage',
  'source',
]);

/**
 * Normalizes a job posting / apply URL by stripping fragments, tracking query
 * parameters, and all query strings on LinkedIn /jobs/view/ URLs.
 */
export function normalizeSourceUrl(rawUrl: string | null | undefined): string {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return trimmed.split('#')[0].trim();
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
  parsed.hash = '';
  const host = parsed.hostname.toLowerCase();
  parsed.hostname = host;

  if (host === 'linkedin.com' || host.endsWith('.linkedin.com')) {
    const liMatch = parsed.pathname.match(/^\/(?:comm\/)?jobs\/view\/(\d+)\/?$/i);
    if (liMatch) {
      return `https://www.linkedin.com/jobs/view/${liMatch[1]}`;
    }
  }

  const keysToDelete: string[] = [];
  parsed.searchParams.forEach((_, key) => {
    const low = key.toLowerCase();
    if (low.startsWith('utm_') || TRACKING_QUERY_PARAMS.has(low)) {
      keysToDelete.push(key);
    }
  });
  for (const key of keysToDelete) {
    parsed.searchParams.delete(key);
  }

  const entries = Array.from(parsed.searchParams.entries()).sort((a, b) =>
    a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])
  );
  parsed.search = '';
  for (const [k, v] of entries) {
    parsed.searchParams.append(k, v);
  }

  const pathname = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, '') : parsed.pathname;
  return `${parsed.protocol}//${parsed.host}${pathname}${parsed.search}`;
}

const GENERIC_GRADE_TITLE_RE =
  /^(?:(?:senior|staff|principal|lead|chief|associate|assistant|deputy|group|junior|executive|managing|global|regional|head|of|the|and|or)\s+)*(?:manager|analyst|associate|consultant|specialist|expert|lead|officer|advisor|architect|director|vice president|assistant vice president|partner|engineer|developer|coordinator|scientist)(?:\s+(?:i|ii|iii|iv|v|1|2|3|4|5))?$/i;

/**
 * Returns true when a title is only a generic grade label (e.g. "Manager",
 * "Senior Analyst", "Lead Expert") with no domain or functional qualifier.
 */
export function isGenericGradeTitle(title: string | null | undefined): boolean {
  const t = normTitle(title);
  if (!t) return true;
  if (GENERIC_GRADE_TITLE_RE.test(t)) return true;
  return false;
}

/**
 * Computes the canonical role_key for deduplication & cross-scan skip persistence.
 * Generic grade titles require >=60 normalized description chars to be mergeable.
 */
export function computeRoleKey(job: {
  id?: string;
  company?: string | null;
  title?: string | null;
  description?: string | null;
  excerpt?: string | null;
}): { role_key: string; mergeable: boolean } {
  const companyKey = normCompany(job.company);
  const titleKey = normTitle(job.title);
  if (!isGenericGradeTitle(job.title)) {
    return {
      role_key: `${companyKey}|${titleKey}`,
      mergeable: Boolean(companyKey && titleKey),
    };
  }
  const descNorm = norm(job.description || job.excerpt || '');
  if (descNorm.length >= 60) {
    return {
      role_key: `${companyKey}|generic|${stableId(descNorm.slice(0, 180))}`,
      mergeable: Boolean(companyKey),
    };
  }
  const uniquePart = job.id || stableId(companyKey, titleKey, 'generic');
  return {
    role_key: `${companyKey}|generic|id:${uniquePart}`,
    mergeable: false,
  };
}

/**
 * Computes a location-independent canonical job ID.
 * Never hashes city/location into the job ID.
 */
export function canonicalJobId(
  company: string,
  title: string,
  description = '',
  uniqueFallback = ''
): string {
  const companyKey = normCompany(company);
  const titleKey = normTitle(title);
  if (!isGenericGradeTitle(title)) {
    return stableId(companyKey, titleKey);
  }
  const descNorm = norm(description);
  if (descNorm.length >= 60) {
    return stableId(companyKey, 'generic', descNorm.slice(0, 180));
  }
  return stableId(companyKey, titleKey, uniqueFallback || 'generic');
}

/**
 * Extracts unique, human-readable city/region entries from merged raw locations.
 */
export function extractCities(locations: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of locations) {
    if (!raw || typeof raw !== 'string') continue;
    const parts = raw.split(/\s*[;|]\s*/);
    for (const part of parts) {
      const cleaned = part
        .replace(/^\s*remote\s*[·\-/:]\s*/i, '')
        .replace(/\(\s*remote\s*\)/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!cleaned) continue;
      if (/^(?:remote|unspecified|n\/a|unknown|global|worldwide|anywhere)$/i.test(cleaned)) {
        const key = cleaned.toLowerCase();
        if (key === 'global' || key === 'worldwide' || key === 'anywhere') {
          if (!seen.has(key)) {
            seen.add(key);
            out.push(cleaned);
          }
        }
        continue;
      }
      const key = cleaned.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push(cleaned);
      }
    }
  }
  return out;
}

/**
 * Picks the highest-priority primary display location across merged locations.
 */
export function pickPrimaryLocation(
  locations: Array<string | null | undefined>,
  title = '',
  description = ''
): string {
  const cleaned = Array.from(
    new Set(locations.map((l) => (l || '').trim()).filter(Boolean))
  );
  if (cleaned.length === 0) return 'Unspecified';
  let best = cleaned[0];
  let bestRank = -1;
  for (const loc of cleaned) {
    const isNonRemote = hasHybridOrOnsiteSignal(title, loc, '');
    const isRem = /\bremote\b|\bwfh\b|\banywhere\b/i.test(loc) && !isNonRemote;
    const isIndia = INDIA_LOC_RE.test(loc);
    const isGlobal = GLOBAL_LOC_RE.test(loc);
    let rank = 0;
    if (isRem && isIndia) rank = 4;
    else if (isRem && isGlobal) rank = 3;
    else if (isRem) rank = 2;
    else if (isIndia) rank = 1;
    if (rank > bestRank) {
      bestRank = rank;
      best = loc;
    }
  }
  void description;
  return best;
}

function parseTimestampMs(raw: string | null | undefined): number | null {
  if (!raw || typeof raw !== 'string') return null;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : ms;
}

const ATS_PLATFORMS = new Set([
  'workday',
  'oracle',
  'greenhouse',
  'lever',
  'smartrecruiters',
  'ashby',
]);

/**
 * Detects LinkedIn reposts (>24h apart) and old ATS/portal jobs reposted on
 * LinkedIn (>14 days older). Returns the truthful earliest posting date when reposted.
 */
export function bestPostedAndRepost(job: RawJobInput): {
  posted_at: string | null;
  original_posted_at: string | null;
  reposted: boolean;
  precision: RawJobInput['precision'];
} {
  const DAY_MS = 86_400_000;
  const liTimes: number[] = [];
  const atsTimes: number[] = [];
  const allTimes: number[] = [];
  let sourceReposted = Boolean(job.reposted);

  const pushTime = (arr: number[], raw: string | null | undefined) => {
    const ms = parseTimestampMs(raw);
    if (ms !== null) {
      arr.push(ms);
      allTimes.push(ms);
    }
  };

  for (const src of job.sources || []) {
    if (src.reposted) sourceReposted = true;
    const plat = (src.platform || '').toLowerCase();
    const rawTs = src.posted_at || src.posted_earliest || src.posted_latest;
    if (plat === 'linkedin') {
      pushTime(liTimes, rawTs);
    } else if (ATS_PLATFORMS.has(plat) || (plat && plat !== 'linkedin')) {
      pushTime(atsTimes, rawTs);
    } else {
      pushTime(allTimes, rawTs);
    }
  }

  const jobPostedMs = parseTimestampMs(job.posted_at);
  if (jobPostedMs !== null) allTimes.push(jobPostedMs);
  const origMs = parseTimestampMs(job.original_posted_at);
  if (origMs !== null) allTimes.push(origMs);
  const earliestFieldMs = parseTimestampMs(job.posted_earliest);
  if (earliestFieldMs !== null) allTimes.push(earliestFieldMs);

  let reposted = sourceReposted;
  let chosenPostedMs: number | null = jobPostedMs;

  const minLi = liTimes.length > 0 ? Math.min(...liTimes) : null;
  const maxLi = liTimes.length > 0 ? Math.max(...liTimes) : null;
  if (minLi !== null && maxLi !== null && maxLi - minLi > DAY_MS) {
    reposted = true;
    chosenPostedMs = minLi;
  }

  const minAts = atsTimes.length > 0 ? Math.min(...atsTimes) : null;
  if (minAts !== null && maxLi !== null && maxLi - minAts > 14 * DAY_MS) {
    reposted = true;
    if (chosenPostedMs === null || minAts < chosenPostedMs) {
      // Keep earliest LinkedIn date if it's already earlier; original_posted_at stores ATS date
      chosenPostedMs = minLi !== null ? minLi : minAts;
    }
  }

  if (chosenPostedMs === null && allTimes.length > 0) {
    chosenPostedMs = Math.min(...allTimes);
  }
  const earliestAll = allTimes.length > 0 ? Math.min(...allTimes) : chosenPostedMs;

  return {
    posted_at: chosenPostedMs !== null ? new Date(chosenPostedMs).toISOString() : job.posted_at ?? null,
    original_posted_at:
      earliestAll !== null ? new Date(earliestAll).toISOString() : job.original_posted_at ?? job.posted_at ?? null,
    reposted,
    precision: job.precision ?? 'day',
  };
}

function mergeSources(existing: RawJobInput['sources'], incoming: RawJobInput['sources']): RawJobInput['sources'] {
  const out: RawJobInput['sources'] = [];
  const byKey = new Map<string, number>();

  for (const rawSrc of [...(existing || []), ...(incoming || [])]) {
    if (!rawSrc) continue;
    const plat = (rawSrc.platform || '').toLowerCase();
    const normUrl = normalizeSourceUrl(rawSrc.url) || rawSrc.url || '';
    const src: RawJobInput['sources'][number] = {
      ...rawSrc,
      platform: plat || rawSrc.platform,
      url: normUrl,
      via: Array.from(new Set(rawSrc.via || [])),
    };
    const key = src.job_id
      ? `id:${src.platform}:${src.job_id}`
      : `url:${src.platform}:${normUrl}`;
    const idx = byKey.get(key);
    if (idx === undefined) {
      byKey.set(key, out.length);
      out.push(src);
    } else {
      const prev = out[idx];
      prev.via = Array.from(new Set([...(prev.via || []), ...(src.via || [])]));
      if (src.reposted) prev.reposted = true;
      const pMs = parseTimestampMs(prev.posted_at);
      const sMs = parseTimestampMs(src.posted_at);
      if (sMs !== null && (pMs === null || sMs < pMs)) {
        prev.posted_at = src.posted_at;
        prev.posted_text = src.posted_text || prev.posted_text;
      }
      if (!prev.job_id && src.job_id) prev.job_id = src.job_id;
    }
  }
  return out;
}

/**
 * Deduplicates an archive map in order by:
 *   1. source ID (platform:job_id)
 *   2. normalized source URL
 *   3. mergeable role_key
 * Keeps the earliest first_seen ID as canonical, tracks merged IDs in alt_ids,
 * merges locations/cities/sources/skill_hits, keeps longest description, and remaps touched.
 */
export function dedupArchiveJobs(
  jobsMap: Record<string, RawJobInput>,
  touched?: Set<string>
): { jobs: Record<string, RawJobInput>; mergedCount: number; remappedIds: Record<string, string> } {
  const entries = Object.values(jobsMap).sort((a, b) => {
    const aMs = parseTimestampMs(a.first_seen) ?? Number.MAX_SAFE_INTEGER;
    const bMs = parseTimestampMs(b.first_seen) ?? Number.MAX_SAFE_INTEGER;
    if (aMs !== bMs) return aMs - bMs;
    return a.id.localeCompare(b.id);
  });

  const out: Record<string, RawJobInput> = {};
  const bySourceId = new Map<string, string>();
  const bySourceUrl = new Map<string, string>();
  const byRoleKey = new Map<string, string>();
  const remappedIds: Record<string, string> = {};
  let mergedCount = 0;

  const indexJob = (job: RawJobInput) => {
    for (const src of job.sources || []) {
      const plat = (src.platform || '').toLowerCase();
      if (src.job_id) bySourceId.set(`${plat}:${src.job_id}`, job.id);
      const nu = normalizeSourceUrl(src.url);
      if (nu && isDirectJobUrl(nu)) bySourceUrl.set(nu, job.id);
    }
    const appNu = normalizeSourceUrl(job.apply_url);
    if (appNu && isDirectJobUrl(appNu)) bySourceUrl.set(appNu, job.id);
    const rk = computeRoleKey(job);
    if (rk.mergeable) byRoleKey.set(rk.role_key, job.id);
  };

  const findMatch = (job: RawJobInput): string | null => {
    // 1. Source ID (platform:job_id)
    for (const src of job.sources || []) {
      const plat = (src.platform || '').toLowerCase();
      if (src.job_id) {
        const hit = bySourceId.get(`${plat}:${src.job_id}`);
        if (hit && out[hit]) return hit;
      }
    }
    // 2. Normalized source URL
    for (const src of job.sources || []) {
      const nu = normalizeSourceUrl(src.url);
      if (nu && isDirectJobUrl(nu)) {
        const hit = bySourceUrl.get(nu);
        if (hit && out[hit]) return hit;
      }
    }
    const appNu = normalizeSourceUrl(job.apply_url);
    if (appNu && isDirectJobUrl(appNu)) {
      const hit = bySourceUrl.get(appNu);
      if (hit && out[hit]) return hit;
    }
    // 3. Mergeable role_key
    const rk = computeRoleKey(job);
    if (rk.mergeable) {
      const hit = byRoleKey.get(rk.role_key);
      if (hit && out[hit]) return hit;
    }
    return null;
  };

  for (const raw of entries) {
    const rk = computeRoleKey(raw);
    const normalizedJob: RawJobInput = {
      ...raw,
      alt_ids: Array.from(new Set((raw.alt_ids || []).filter((aid) => aid && aid !== raw.id))),
      locations: Array.from(new Set([raw.location, ...(raw.locations || [])].filter((l) => Boolean(l && l.trim())))),
      sources: mergeSources([], raw.sources || []),
      apply_url: raw.apply_url ? normalizeSourceUrl(raw.apply_url) || raw.apply_url : raw.apply_url,
      role_key: rk.role_key,
    };
    const matchId = findMatch(normalizedJob);
    if (!matchId) {
      const postedMeta = bestPostedAndRepost(normalizedJob);
      normalizedJob.cities = extractCities(normalizedJob.locations || []);
      normalizedJob.location = pickPrimaryLocation(normalizedJob.locations || [], normalizedJob.title, normalizedJob.description || '');
      normalizedJob.posted_at = postedMeta.posted_at;
      normalizedJob.original_posted_at = postedMeta.original_posted_at;
      normalizedJob.reposted = postedMeta.reposted;
      out[normalizedJob.id] = normalizedJob;
      indexJob(normalizedJob);
      continue;
    }

    const canon = out[matchId];
    mergedCount += 1;
    remappedIds[normalizedJob.id] = canon.id;
    if (touched && touched.has(normalizedJob.id)) {
      touched.delete(normalizedJob.id);
      touched.add(canon.id);
    }

    canon.alt_ids = Array.from(
      new Set([
        ...(canon.alt_ids || []),
        normalizedJob.id,
        ...(normalizedJob.alt_ids || []),
      ].filter((aid) => aid && aid !== canon.id))
    );
    canon.locations = Array.from(
      new Set([...(canon.locations || []), ...(normalizedJob.locations || [])].filter(Boolean))
    );
    canon.cities = extractCities(canon.locations);
    canon.sources = mergeSources(canon.sources, normalizedJob.sources);
    canon.platforms = Array.from(new Set([...(canon.platforms || []), ...(normalizedJob.platforms || [])]));
    canon.skill_hits = Array.from(new Set([...(canon.skill_hits || []), ...(normalizedJob.skill_hits || [])]));

    if ((normalizedJob.description?.length ?? 0) > (canon.description?.length ?? 0)) {
      canon.description = normalizedJob.description;
      canon.excerpt = normalizedJob.excerpt || normalizedJob.description?.slice(0, 680);
      canon.desc_chars = normalizedJob.description?.length ?? 0;
    }
    canon.location = pickPrimaryLocation(canon.locations, canon.title, canon.description || '');
    canon.is_remote_flag = Boolean(canon.is_remote_flag || normalizedJob.is_remote_flag);
    canon.in_latest_scan = Boolean(canon.in_latest_scan || normalizedJob.in_latest_scan);
    canon.closed = Boolean(canon.closed && normalizedJob.closed);
    canon.remote_hint = canon.remote_hint || normalizedJob.remote_hint;
    canon.employer_workplace = canon.employer_workplace || normalizedJob.employer_workplace;
    canon.in_latest_scan = Boolean(canon.in_latest_scan || normalizedJob.in_latest_scan);
    canon.verified_open_at =
      [canon.verified_open_at, normalizedJob.verified_open_at].filter((v): v is string => Boolean(v)).sort().pop() ?? null;

    const cFirst = parseTimestampMs(canon.first_seen);
    const nFirst = parseTimestampMs(normalizedJob.first_seen);
    if (nFirst !== null && (cFirst === null || nFirst < cFirst)) canon.first_seen = normalizedJob.first_seen;
    const cLast = parseTimestampMs(canon.last_seen);
    const nLast = parseTimestampMs(normalizedJob.last_seen);
    if (nLast !== null && (cLast === null || nLast > cLast)) canon.last_seen = normalizedJob.last_seen;

    const mergedApply = resolveDirectApplyUrl({
      apply_url: canon.apply_url,
      sources: [...canon.sources, ...(normalizedJob.apply_url ? [{ url: normalizedJob.apply_url }] : [])],
    });
    if (mergedApply) canon.apply_url = normalizeSourceUrl(mergedApply) || mergedApply;

    if (typeof normalizedJob.applicants_n === 'number') {
      canon.applicants_n = typeof canon.applicants_n === 'number'
        ? Math.max(canon.applicants_n, normalizedJob.applicants_n)
        : normalizedJob.applicants_n;
    }
    if (!canon.applicants_text && normalizedJob.applicants_text) canon.applicants_text = normalizedJob.applicants_text;
    if (!canon.seniority_level && normalizedJob.seniority_level) canon.seniority_level = normalizedJob.seniority_level;
    if (!canon.employment_type && normalizedJob.employment_type) canon.employment_type = normalizedJob.employment_type;
    if (!canon.industries && normalizedJob.industries) canon.industries = normalizedJob.industries;

    const postedMeta = bestPostedAndRepost(canon);
    canon.posted_at = postedMeta.posted_at;
    canon.original_posted_at = postedMeta.original_posted_at;
    canon.reposted = postedMeta.reposted;
    canon.role_key = computeRoleKey(canon).role_key;
    indexJob(canon);
  }

  return { jobs: out, mergedCount, remappedIds };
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
    candidates.push(normalizeSourceUrl(job.apply_url) || job.apply_url.trim());
  }
  for (const src of job.sources || []) {
    if (src?.url && isDirectJobUrl(src.url)) {
      candidates.push(normalizeSourceUrl(src.url) || src.url.trim());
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
  /\bhybrid\b(?!\s+(?:multi[- ]?)?cloud)|\bon[- ]?site\b|\bin[- ]?office\b|\bin[- ]?person\b|\bwfo\b|\boffice[- ]based\b|\bfull[- ]?time\s+(?:in[- ]?)?office\b/i;

const NEGATIVE_REMOTE_RE =
  /\b(?:not\s+(?:a\s+)?remote(?:-only)?|no\s+remote|non[- ]?remote|remote\s+(?:work\s+)?(?:is\s+)?not\s+(?:available|offered|eligible|permitted|an\s+option))\b/gi;

const WFH_PERK_BOILERPLATE_RE =
  /\b(?:work(?:ing)?\s+from\s+home|wfh)\s+(?:equipment|stipend|allowance|reimbursement|budget|setup|kit)\b/gi;

const HEAD_REMOTE_RE =
  /\bremote\b|\bwork(?:ing)?\s+from\s+home\b|\bwfh\b|\bwork(?:ing)?\s+from\s+anywhere\b|\bwfa\b|\btelecommut(?:e|ing)?\b|\bhome[- ]based\b/i;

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
  const head = `${decodeHtmlEntities(title)} ${decodeHtmlEntities(location)}`;
  if (HEAD_NON_REMOTE_RE.test(head)) return true;
  return onsiteRe.test(`${head}\n${decodeHtmlEntities(description)}`);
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
  const cleanHead = `${decodeHtmlEntities(title)} ${decodeHtmlEntities(location)}`
    .replace(NEGATIVE_REMOTE_RE, ' ')
    .replace(WFH_PERK_BOILERPLATE_RE, ' ');
  if (HEAD_REMOTE_RE.test(cleanHead)) return true;
  const cleanFull = `${cleanHead}\n${decodeHtmlEntities(description)}`
    .replace(NEGATIVE_REMOTE_RE, ' ')
    .replace(WFH_PERK_BOILERPLATE_RE, ' ');
  return remoteRe.test(cleanFull);
}

const INDIA_LOC_RE =
  /\bindia\b|pan[- ]?india|mumbai|bengaluru|bangalore|pune|gurugram|gurgaon|hyderabad|chennai|noida|delhi|kolkata|ahmedabad|ist\s+timezone/i;

const GLOBAL_LOC_RE =
  /\bworldwide\b|\bglobal\b|\banywhere\b|\bwork(?:ing)?\s+from\s+anywhere\b|\binternational\b|\bapac\b|asia[- ]?pacific/i;

const FOREIGN_LOC_RE =
  /\bunited\s+states\b|\busa\b|\bu\.s\.a?\b|(?:,\s*|\(\s*|\bremote[ ,·/|-]+)us\b|\bunited\s+kingdom\b|\buk\b|\bu\.k\.|\bcanada\b|\baustralia\b|\bnew\s+zealand\b|\bgermany\b|\bfrance\b|\bnetherlands\b|\bspain\b|\bitaly\b|\bpoland\b|\bbulgaria\b|\bromania\b|\bserbia\b|\bhungary\b|\bczech(?:ia)?\b|\bslovakia\b|\bslovenia\b|\bcroatia\b|\bturkey\b|türkiye|\bvietnam\b|\bthailand\b|\bmalaysia\b|\btaiwan\b|\bkorea\b|\bchina\b|\bhong\s+kong\b|\bisrael\b|\begypt\b|\bnigeria\b|\bkenya\b|\bmorocco\b|\btunisia\b|\bpakistan\b|\bkar[aā]chi\b|\blahore\b|\bislamabad\b|\bbangladesh\b|\bsri\s+lanka\b|\bnepal\b|\bbrazil\b|\bmexico\b|\bargentina\b|\bcolombia\b|\bperu\b|\bchile\b|\buruguay\b|\becuador\b|\bcosta\s+rica\b|\bpanama\b|\bpuerto\s+rico\b|\blatam\b|\beurope\b|\beu\b|\bemea\b|\bphilippines\b|\bsingapore\b|\bindonesia\b|\bjapan\b|\bireland\b|\bswitzerland\b|\bportugal\b|\bsweden\b|\bnorway\b|\bdenmark\b|\bbelgium\b|\baustria\b|\blatvia\b|\blithuania\b|\bestonia\b|\bgreece\b|\balbania\b|\bukraine\b|\bsouth\s+africa\b|\buae\b|\bdubai\b|\bscotland\b|\bwales\b|\bengland\b|\bmanchester\b|\bdublin\b|\bmadrid\b|\bbarcelona\b|\blisbon\b|\bmilan\b|\brome\b|\bvienna\b|\bzurich\b|\bstockholm\b|\boslo\b|\bcopenhagen\b|\bhelsinki\b|\bwarsaw\b|\bprague\b|\bbudapest\b|\bbucharest\b|\bsofia\b|\bbelgrade\b|\bistanbul\b|\btel\s+aviv\b|\btokyo\b|\bseoul\b|\bmanila\b|\bjakarta\b|\bbangkok\b|\bkuala\s+lumpur\b|\bho\s+chi\s+minh\b|\bhanoi\b|\bnorth\s+america\b|\bbay\s+area\b|\berie[- ]meadville\b|\blondon\b|\bnew\s+york\b|\bsydney\b|\bvancouver\b|\btoronto\b|\bdallas\b|\baustin\b|\bchicago\b|\bboston\b|\bseattle\b|\batlanta\b|\bdenver\b|\bmiami\b|\bsan\s+francisco\b|\blos\s+angeles\b|\bcharlotte\b|\bphiladelphia\b|\bphoenix\b|\bhouston\b|\bdetroit\b|\bminneapolis\b|\bsan\s+diego\b|\bsan\s+jose\b|\b(?:pennsylvania|texas|florida|california|virginia|ohio|massachusetts|colorado|georgia|michigan|illinois|arizona|maryland|new\s+jersey|washington|oregon|utah|minnesota|tennessee|indiana|missouri|wisconsin|alabama|connecticut|iowa|kentucky|louisiana|nevada|oklahoma|south\s+carolina|north\s+carolina)\b|,\s*(?:AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY|DC)\b/i;

const FOREIGN_JD_LOCK_RE =
  /\b(?:must|need\s+to|required\s+to)\s+(?:be\s+)?(?:located|reside|live|based)\s+in\s+(?:the\s+)?(?:us|u\.s\.|usa|united\s+states|uk|u\.k\.|united\s+kingdom|canada|europe|eu|australia|germany|brazil|france|spain)\b|\b(?:authorized|eligible)\s+to\s+work\s+in\s+(?:the\s+)?(?:us|u\.s\.|usa|united\s+states|uk|u\.k\.|united\s+kingdom|canada|australia)\b|\b(?:eligibility|authori[sz]ation)\s+to\s+work\s+in\s+(?:the\s+)?(?:u\.s\.|usa|united\s+states)|\bright\s+to\s+work\s+in\s+(?:the\s+)?(?:uk|u\.k\.|united\s+kingdom|eu|europe|australia|canada)\b|\b(?:us|u\.s\.|united\s+states|uk|u\.k\.|canada)[- ]only\b|\bremote\s+(?:within|in|across|only\s+in)\s+(?:the\s+)?(?:us|u\.s\.|usa|united\s+states|uk|u\.k\.|united\s+kingdom|canada|north\s+america|europe|eu|latam|australia|germany)\b|\b(?:us|u\.s\.)\s+citizens?\s+(?:or|and)\s+(?:green\s+card|permanent\s+resident)\b|\bstem[- ]opt\b|remoto\s+desde\s+(?:sudam[eé]rica|latinoam[eé]rica|am[eé]rica\s+latina|chile|colombia|m[eé]xico|argentina|per[uú]|brasil)/i;

const SENIOR_8YR_JD_RE =
  /\b(?:7|8|9|10|11|12)\s*\+\s*years\b|\b(?:8|9|10)\s*(?:to|-|–)\s*(?:1[0-5])\s*years\b/i;

const JUNIOR_ONLY_JD_RE =
  /\b(?:0\s*[-–]\s*[23]|1\s*[-–]\s*[23])\s*years\b|\bfresh(?:er|\s+graduate)\b/i;

const SENIOR_TITLE_GUARD_RE =
  /senior|\bsr\.?\b|lead|manager|director|\bvp\b|\bavp\b|principal|head|staff|chief/i;

/** True for "India", "Anywhere in India" or no location at all; false once a city, state or other country is named. */
export function namesNoSpecificPlace(location: string): boolean {
  return !decodeHtmlEntities(location || '')
    .replace(/\b(?:pan|across|anywhere|multiple|various|all|locations?|cities|in|india|remote|worldwide|global|unspecified)\b/gi, '')
    .replace(/[^\p{L}]/gu, '');
}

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
  const cleanTitle = decodeHtmlEntities(title);
  const cleanLoc = decodeHtmlEntities(location);
  const head = `${cleanTitle} ${cleanLoc}`;
  if (INDIA_LOC_RE.test(head)) return false;

  // Check location independently so words like "Global" or "APAC" in a job title
  // (e.g. "Manager, Global Web Ecosystem" in "Washington, DC" or "CRO, APAC" in "Australia")
  // NEVER mask a foreign country/city restriction in the location field.
  if (FOREIGN_LOC_RE.test(cleanLoc) && !GLOBAL_LOC_RE.test(cleanLoc)) {
    return true;
  }

  // Also reject explicit foreign country/city tags in title when location is not India/Global
  if (FOREIGN_LOC_RE.test(cleanTitle) && !GLOBAL_LOC_RE.test(cleanLoc)) {
    return true;
  }

  const desc = decodeHtmlEntities(description);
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
  private domainDataMatchers: { label: string; re: RegExp }[];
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

    this.domainDataMatchers = Object.entries(cfg.domain.data?.terms ?? {}).map(([label, pat]) => ({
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
  ): { remote_type: RemoteType; remote_label: string; is_remote: boolean; geo_restricted: boolean; points: number; unproven?: boolean } {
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
        unproven: true,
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

    const strippedLoc = loc.replace(/^\s*(?:remote|home[- ]based)\s*[·|/\-,]\s*/i, '').trim();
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
    /** Domain score on each lane's own scale. */
    domainPoints: Record<JobLane, number>;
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

    const creditHits = this.domainCoreMatchers.filter((dc) => dc.re.test(text)).map((dc) => dc.label);
    const dataHits = this.domainDataMatchers.filter((dd) => dd.re.test(text)).map((dd) => dd.label);
    const techHits = this.domainTechMatchers.filter((dt) => dt.re.test(text)).map((dt) => dt.label);
    const coreHits = [...creditHits, ...dataHits];

    const { core, techniques } = this.cfg.domain;
    const rawTechPts = Math.round(techHits.length * techniques.each);
    const domainScore = (hits: number, each: number, cap: number, techCap: number) =>
      Math.min(this.cfg.weights.domain, Math.min(cap, hits * each) + Math.min(techCap, rawTechPts));
    const cd = this.cfg.credit_lane?.domain ?? { each: core.each, cap: core.cap, techniques_cap: techniques.cap };
    const domainPoints: Record<JobLane, number> = {
      credit: domainScore(creditHits.length, cd.each, cd.cap, cd.techniques_cap),
      data: domainScore(coreHits.length, core.each, core.cap, techniques.cap),
    };

    return {
      toolPoints,
      toolPointsByKey,
      domainPoints,
      matched: {
        priority_tools: priorityTools,
        secondary_tools: secondaryTools,
        core: coreHits,
        credit: creditHits,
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

  band(total: number, lane: JobLane = 'data'): 'Tier 1' | 'Tier 2' | 'Tier 3' | null {
    return bandFor(total, lane, this.cfg);
  }

  score(job: RawJobInput, nowMs: number = Date.now()): ScoredJobRecord {
    const title = decodeHtmlEntities(job.title || '').replace(/\s+/g, ' ').trim();
    const company = decodeHtmlEntities(job.company || '').replace(/\s+/g, ' ').trim();
    const desc = decodeHtmlEntities(job.description || job.excerpt || '');
    const emp = this.matchEmployer(company);
    const allLocations = Array.from(
      new Set(
        [job.location, ...(job.locations || [])]
          .map((l) => decodeHtmlEntities(l || '').replace(/\s+/g, ' ').trim())
          .filter(Boolean)
      )
    );
    const primaryLocation = pickPrimaryLocation(allLocations, title, desc);
    const cities = extractCities(allLocations);
    const postedMeta = bestPostedAndRepost(job);
    const normalizedForKey = { ...job, title, company, description: desc };
    const roleKeyInfo = computeRoleKey(normalizedForKey);
    const altIds = Array.from(new Set((job.alt_ids || []).filter((aid) => aid && aid !== job.id)));

    const remoteInfo = this.classifyRemote(
      allLocations.length > 1 ? allLocations.join(' ; ') : primaryLocation,
      title,
      desc,
      Boolean(job.is_remote_flag)
    );
    const verticalInfo = this.classifyVerticals(title, desc);
    const { cls } = this.roleFit(title);

    const combinedText = `${title}\n${desc}`;
    const extracted = this.extractToolsAndDomain(combinedText);
    const coreHits = extracted.matched.core.length;
    const lane = resolveLane(title, extracted.matched.credit?.length ?? 0, this.cfg);
    const read = job.has_full_jd === false ? false : desc.length >= 120;

    if (!cls) {
      return {
        ...job,
        lane,
        title,
        company,
        location: primaryLocation,
        locations: allLocations,
        cities,
        role_key: roleKeyInfo.role_key,
        alt_ids: altIds,
        posted_at: postedMeta.posted_at,
        original_posted_at: postedMeta.original_posted_at,
        reposted: postedMeta.reposted,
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
    let domainPts = extracted.domainPoints[lane];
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

    const age = ageHours(postedMeta.posted_at, nowMs);
    const freshPts = this.freshnessPoints(age, job.applicants_n);
    const base = rolePts + extracted.toolPoints + domainPts + empPts + senPts + remoteInfo.points;
    const total = Math.min(cap, Math.round(base + freshPts));

    // The employer's own site says office while another source says remote, or nothing was said at all.
    const officeConflict = job.employer_workplace === 'office' && Boolean(job.is_remote_flag) && remoteInfo.is_remote;
    let verifyReason: ScoredJobRecord['verify_reason'];
    if (officeConflict) verifyReason = 'employer_says_office';
    else if (remoteInfo.unproven && job.remote_hint && (!read || allLocations.some(namesNoSpecificPlace))) {
      // A description that was read, never says remote and names a city is an ordinary office role.
      verifyReason = read ? 'no_remote_wording' : job.remote_hint === 'email_alert' ? 'email_alert' : 'jd_not_loaded';
    }
    const verifyRemote =
      Boolean(verifyReason) &&
      (lane === 'credit' || (!read && creditTitleKind(title) !== 'none')) &&
      !hasNonIndiaGeoRestriction(title, primaryLocation, desc);

    // A role the employer marks office is not remote just because its text mentions the word.
    const officeOnly = job.employer_workplace === 'office' && !job.is_remote_flag;

    let excluded: string | null = null;
    const directUrl = resolveDirectApplyUrl(job);
    if (!directUrl) {
      excluded = 'no_direct_apply_url';
    }
    if (!excluded && this.cfg.remote_only && (!remoteInfo.is_remote || officeOnly) && !verifyRemote) {
      excluded = remoteInfo.geo_restricted ? 'geo_restricted' : 'non_remote';
    }
    if (!excluded && age !== null && age > laneMaxAgeHours(lane, this.cfg)) {
      excluded = 'stale_posting';
    }
    // An older credit role must still be visible in a scan, or have been checked directly.
    const verifyAfter = this.cfg.credit_lane?.verify_after_hours;
    if (!excluded && lane === 'credit' && verifyAfter && age !== null && age > verifyAfter) {
      const seen = [job.last_seen, job.verified_open_at]
        .map((v) => ageHours(v, nowMs))
        .filter((v): v is number => v !== null);
      if (seen.length > 0 && Math.min(...seen) > verifyAfter) excluded = 'unverified_open';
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
    if (verifyRemote) {
      // Compared as if remote, since that is the open question. A role failing another rule is just non-remote.
      const ifRemote = total + (officeConflict ? 0 : this.cfg.remote.remote_india_points);
      excluded = !excluded && ifRemote >= laneThreshold('credit', this.cfg) ? 'verify_remote' : excluded ?? 'non_remote';
    }
    if (!excluded && total < laneThreshold(lane, this.cfg)) {
      excluded = 'below_threshold';
    }

    return {
      ...job,
      lane,
      title,
      company,
      location: primaryLocation,
      locations: allLocations,
      cities,
      role_key: roleKeyInfo.role_key,
      alt_ids: altIds,
      posted_at: postedMeta.posted_at,
      original_posted_at: postedMeta.original_posted_at,
      reposted: postedMeta.reposted,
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
      verify_reason: excluded === 'verify_remote' ? verifyReason : undefined,
      band: excluded ? null : this.band(total, lane),
    };
  }
}

/** The lowest band starts at the lane's own cut-off, so a qualifying credit role always has a band. */
export function bandFor(total: number, lane: JobLane, cfg: ScoringConfig): 'Tier 1' | 'Tier 2' | 'Tier 3' | null {
  const hit = cfg.bands.find((b) => total >= b.min);
  if (hit) return hit.label;
  return lane === 'credit' && total >= laneThreshold(lane, cfg) ? 'Tier 3' : null;
}

/** Lane of a scored job; derived from the title for payloads published before lanes existed. */
export function jobLane(job: ScoredJobRecord): JobLane {
  return job.lane ?? resolveLane(job.title, job.matched.credit?.length ?? 0);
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
  const lane = jobLane(job);
  const maxAgeHours = laneMaxAgeHours(lane, cfg);
  const threshold = laneThreshold(lane, cfg);
  if (age !== null && age > maxAgeHours && (!liveExcluded || liveExcluded === 'below_threshold' || liveExcluded === 'verify_remote')) {
    liveExcluded = 'stale_posting';
  } else if (liveExcluded === 'stale_posting' && (age === null || age <= maxAgeHours)) {
    liveExcluded = liveTotal >= threshold ? null : 'below_threshold';
  }
  if (liveExcluded === 'below_threshold' && liveTotal >= threshold) {
    liveExcluded = null;
  } else if (!liveExcluded && liveTotal < threshold) {
    liveExcluded = 'below_threshold';
  }
  const liveBand = liveExcluded
    ? null
    : bandFor(liveTotal, lane, cfg);

  return {
    age_hours: age,
    live_fresh: liveFresh,
    live_total: liveTotal,
    live_band: liveBand,
    live_excluded: liveExcluded,
  };
}

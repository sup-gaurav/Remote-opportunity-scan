import * as cheerio from 'cheerio';
import type {
  QueryStatusRecord,
  RawJobInput,
  SkillQueryDef,
} from '../scanner/types';
import {
  canonicalJobId,
  decodeHtmlEntities,
  hasHybridOrOnsiteSignal,
  hasNonIndiaGeoRestriction,
  hasPositiveRemoteSignal,
  isDirectJobUrl,
  namesNoSpecificPlace,
  normalizeSourceUrl,
  parseRelativeBounds,
  separateHtmlBlockTags,
} from '../scanner/scoring';
import {
  CREDIT_MAX_AGE_HOURS,
  DATA_MAX_AGE_HOURS,
  RELEVANT_TITLE_RE,
  creditTitleKind,
  isTooOldToCollect,
} from '../scanner/lanes';

const LINKEDIN_SEARCH_API =
  'https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search';
const LINKEDIN_DETAIL_API =
  'https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/';

const SAS_TITLE_RE = /\bsas\b|statistical programmer/i;

/** JD read order: credit titles, then titles that may be credit or SAS, then the rest. */
function titlePriority(title: string): number {
  const kind = creditTitleKind(title);
  if (kind === 'credit') return 2;
  return kind === 'possible' || SAS_TITLE_RE.test(title) ? 1 : 0;
}

function isAllowedLinkedinUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname.toLowerCase() === 'www.linkedin.com' &&
      parsed.pathname.startsWith('/jobs-guest/')
    );
  } catch {
    return false;
  }
}

async function liFetch(url: string, timeoutMs = 9500): Promise<Response> {
  if (!isAllowedLinkedinUrl(url)) {
    throw new Error(`Blocked disallowed LinkedIn host/path: ${url}`);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      method: 'GET',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Long waits are taken in short steps. */
async function pause(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 5000) await sleep(Math.min(left, 5000));
}

const MIN_SEARCH_GAP_MS = 900;
const MAX_SEARCH_GAP_MS = 4500;

/** Gap between search pages: doubles each time LinkedIn says "too many requests", then eases back. */
class SearchPacer {
  gapMs = MIN_SEARCH_GAP_MS;
  slowDown() {
    this.gapMs = Math.min(MAX_SEARCH_GAP_MS, this.gapMs * 2);
  }
  easeOff() {
    this.gapMs = Math.max(MIN_SEARCH_GAP_MS, this.gapMs * 0.93);
  }
}

/** LinkedIn's own Retry-After if it sends one, within reason. */
function retryAfterMs(resp: Response, fallbackMs: number): number {
  const seconds = Number(resp.headers.get('retry-after'));
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 60) * 1000 : fallbackMs;
}

function looksBlocked(html: string): boolean {
  const low = (html || '').slice(0, 6000).toLowerCase();
  return (
    low.includes('authwall') ||
    low.includes('sign in to linkedin') ||
    low.includes('captcha') ||
    low.includes('linkedin.com/checkpoint')
  );
}

function parseApplicants(text: string): number | null {
  if (!text) return null;
  const low = text.toLowerCase();
  const m = low.match(/(\d[\d,]*)/);
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ''));
  if (!Number.isFinite(n)) return null;
  if (low.includes('first') || low.includes('among')) return Math.max(0, n - 1);
  if (low.includes('over') || low.includes('+')) return n + 1;
  return n;
}

function cleanText(html: string): string {
  if (!html) return '';
  const $ = cheerio.load(separateHtmlBlockTags(html));
  return decodeHtmlEntities($.text()).replace(/\s+/g, ' ').trim();
}

interface LinkedinCard {
  jobId: string;
  title: string;
  company: string;
  location: string;
  postedText: string;
  postedDate: string;
  badge: string;
  via: string[];
  windowHours: number;
}

export interface CachedLinkedinDetail {
  description: string;
  posted_at?: string | null;
  applicants_text?: string | null;
  applicants_n?: number | null;
  seniority_level?: string | null;
  employment_type?: string | null;
  industries?: string | null;
}

interface LinkedinDetail {
  description?: string;
  seniority_level?: string;
  employment_type?: string;
  industries?: string;
  applicants_text?: string;
  applicants_n?: number | null;
  posted_text?: string;
  posted_date?: string;
  telecommute?: boolean;
  applicant_locations?: string;
  reposted?: boolean;
  apply_url?: string;
  closed?: boolean;
  fromCache?: boolean;
  ok: boolean;
  throttled?: boolean;
}

function parseSearchCards(markup: string, queryId: string, windowHours: number): LinkedinCard[] {
  const $ = cheerio.load(markup || '');
  const cards: LinkedinCard[] = [];
  $('[data-entity-urn]').each((_, el) => {
    const urn = $(el).attr('data-entity-urn') || '';
    const m = urn.match(/jobPosting:(\d+)/);
    if (!m) return;
    const jobId = m[1];
    const title = $(el).find('.base-search-card__title').text().trim();
    const company = $(el).find('.base-search-card__subtitle').text().trim();
    const location = $(el).find('.job-search-card__location').text().trim();
    const postedText = $(el).find('time').text().trim();
    const postedDate = $(el).find('time').attr('datetime') || '';
    const badge = $(el).find('.job-posting-benefits__text').text().trim();
    if (!title || !company) return;
    cards.push({
      jobId,
      title,
      company,
      location,
      postedText,
      postedDate,
      badge,
      via: [queryId],
      windowHours,
    });
  });
  return cards;
}

function unwrapLinkedinApplyUrl(rawHtml: string): string | undefined {
  const found = rawHtml.match(/https?:\/\/[^"\s<>-]+[^"\s<>]*/i);
  if (!found) return undefined;
  const cleaned = found[0].replace(/&amp;/g, '&').replace(/\\+$/, '');
  try {
    const parsed = new URL(cleaned);
    const wrapped = parsed.searchParams.get('url');
    if (wrapped) {
      const decoded = decodeURIComponent(wrapped);
      if (isDirectJobUrl(decoded)) return decoded;
    }
  } catch {
    // Ignore parse error and fall through
  }
  return isDirectJobUrl(cleaned) ? cleaned : undefined;
}

function extractJobPostingJsonLd($: cheerio.CheerioAPI): {
  telecommute?: boolean;
  applicant_locations?: string;
  posted_date?: string;
  description?: string;
} {
  const result: {
    telecommute?: boolean;
    applicant_locations?: string;
    posted_date?: string;
    description?: string;
  } = {};

  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const obj = node as Record<string, unknown>;
    if (Array.isArray(obj['@graph'])) walk(obj['@graph']);
    const typeVal = obj['@type'];
    const isJobPosting =
      typeVal === 'JobPosting' || (Array.isArray(typeVal) && typeVal.includes('JobPosting'));
    if (!isJobPosting) return;

    const jlt = obj.jobLocationType;
    if (
      (typeof jlt === 'string' && /telecommute/i.test(jlt)) ||
      (Array.isArray(jlt) && jlt.some((v) => typeof v === 'string' && /telecommute/i.test(v)))
    ) {
      result.telecommute = true;
    }

    const req = obj.applicantLocationRequirements;
    if (req) {
      const items = Array.isArray(req) ? req : [req];
      const names = items
        .map((it) => {
          if (typeof it === 'string') return it.trim();
          if (it && typeof it === 'object') {
            const name = (it as Record<string, unknown>).name;
            return typeof name === 'string' ? name.trim() : '';
          }
          return '';
        })
        .filter(Boolean);
      if (names.length > 0) {
        result.applicant_locations = Array.from(new Set(names)).join(', ');
      }
    }

    if (typeof obj.datePosted === 'string' && obj.datePosted.trim()) {
      result.posted_date = obj.datePosted.trim();
    }
    if (typeof obj.description === 'string' && obj.description.trim()) {
      const cleaned = cleanText(obj.description);
      if (cleaned) result.description = cleaned;
    }
  };

  $('script[type="application/ld+json"]').each((_, el) => {
    const raw = $(el).contents().text().trim();
    if (!raw) return;
    try {
      walk(JSON.parse(raw));
    } catch {
      // Malformed JSON-LD block; ignore safely
    }
  });
  return result;
}

function parseDetailHtml(markup: string): LinkedinDetail {
  const $ = cheerio.load(markup || '');
  const out: LinkedinDetail = { ok: true };

  const jsonLd = extractJobPostingJsonLd($);
  if (jsonLd.telecommute) out.telecommute = true;
  if (jsonLd.applicant_locations) out.applicant_locations = jsonLd.applicant_locations;
  if (jsonLd.posted_date) out.posted_date = jsonLd.posted_date;

  const body = $('.show-more-less-html__markup').first().length
    ? $('.show-more-less-html__markup').first()
    : $('.description__text').first();
  if (body.length) {
    const html = body.html() || '';
    const txt = cleanText(html);
    if (txt) out.description = txt;
  }
  if (!out.description && jsonLd.description) {
    out.description = jsonLd.description;
  }

  $('.description__job-criteria-item').each((_, item) => {
    const head = $(item).find('.description__job-criteria-subheader').text().trim().toLowerCase();
    const value = $(item).find('.description__job-criteria-text').text().trim();
    if (!head || !value) return;
    if (head.includes('seniority')) out.seniority_level = value;
    else if (head.includes('employment')) out.employment_type = value;
    else if (head.includes('industr')) out.industries = value;
  });

  const applicants = $('.num-applicants__caption').first().text().trim();
  if (applicants) {
    out.applicants_text = applicants;
    out.applicants_n = parseApplicants(applicants);
  }

  const posted = $('.posted-time-ago__text').first().text().trim();
  if (posted) {
    out.posted_text = posted;
    out.reposted = posted.toLowerCase().includes('repost');
  }

  const applyCode = $('code#applyUrl').first().html() || '';
  if (applyCode) {
    const directExternal = unwrapLinkedinApplyUrl(applyCode);
    if (directExternal) out.apply_url = directExternal;
  }

  const pageTextLow = $.text().slice(0, 4500).toLowerCase();
  if ($('.closed-job').length > 0 || pageTextLow.includes('no longer accepting applications')) {
    out.closed = true;
  }

  return out;
}

async function fetchLinkedinPaginatedQuery(
  keywords: string,
  location: string,
  queryId: string,
  hours: number,
  maxPages: number,
  startOffset: number,
  pacer: SearchPacer
): Promise<{
  cards: LinkedinCard[];
  state: string;
  pages: number;
  capped: boolean;
  throttled: boolean;
  /** Where to continue if the query was cut short. */
  nextStart: number;
  cutBy?: string;
}> {
  const cards: LinkedinCard[] = [];
  const seenIds = new Set<string>();
  let start = Math.max(0, startOffset);
  let pages = 0;
  let capped = false;
  let state = 'ok';
  let throttled = false;
  let cutBy: string | undefined;

  // LinkedIn's logged-out guest API ignores f_WT=2 and returns identical on-site
  // cards unless an explicit remote term appears in `keywords`. Always keep the
  // wrapper crisp so LinkedIn's search parser never drops or truncates the query.
  const remoteKeywords =
    /\bremote\b|remotely|work from home|\bwfh\b|work from anywhere|home[- ]based/i.test(keywords)
      ? keywords
      : location.toLowerCase().includes('worldwide')
        ? `(${keywords}) remote`
        : `(${keywords}) (remote OR "work from home")`;

  while (pages < maxPages) {
    const params = new URLSearchParams({
      keywords: remoteKeywords,
      location,
      f_WT: '2',
      f_TPR: `r${Math.round(hours * 3600)}`,
      sortBy: 'DD',
      start: String(start),
    });
    const url = `${LINKEDIN_SEARCH_API}?${params.toString()}`;

    let resp: Response;
    try {
      resp = await liFetch(url);
      if (resp.status === 429) {
        pacer.slowDown();
        await pause(retryAfterMs(resp, 5000));
        resp = await liFetch(url);
      }
    } catch {
      cutBy = 'network error';
      state = pages === 0 ? 'network_error' : 'partial';
      break;
    }

    pages += 1;
    if (resp.status === 400 && start > 0) {
      if (pages === 1) state = 'ok';
      break; // LinkedIn returns 400 past the final page
    }
    if (resp.status === 429) {
      state = pages === 1 ? 'throttled' : 'partial';
      cutBy = 'rate limit';
      throttled = true;
      break;
    }
    if (!resp.ok) {
      state = pages === 1 ? `http_${resp.status}` : 'partial';
      cutBy = `HTTP ${resp.status}`;
      break;
    }

    const html = await resp.text();
    pacer.easeOff();
    if (looksBlocked(html)) {
      state = pages === 1 ? 'blocked' : 'partial';
      cutBy = 'sign-in page';
      throttled = true;
      break;
    }

    const parsed = parseSearchCards(html, queryId, hours);
    const fresh = parsed.filter((c) => !seenIds.has(c.jobId));
    if (fresh.length === 0) break;

    for (const c of fresh) {
      seenIds.add(c.jobId);
      cards.push(c);
    }
    start += parsed.length;

    if (pages === maxPages && parsed.length >= 10) {
      capped = true;
    }
    if (pages < maxPages) {
      await sleep(pacer.gapMs);
    }
  }

  return { cards, state, pages, capped, throttled, nextStart: start, cutBy };
}

async function fetchLinkedinJobDetail(jobId: string): Promise<LinkedinDetail> {
  const url = `${LINKEDIN_DETAIL_API}${encodeURIComponent(jobId)}`;
  try {
    let resp = await liFetch(url);
    if (resp.status === 429) {
      await sleep(2500);
      resp = await liFetch(url);
    }
    if (resp.status === 404) {
      return { ok: true, closed: true };
    }
    if (resp.status === 429) {
      return { ok: false, throttled: true };
    }
    if (!resp.ok) {
      return { ok: false };
    }
    const html = await resp.text();
    if (looksBlocked(html)) {
      return { ok: false, throttled: true };
    }
    return parseDetailHtml(html);
  } catch {
    return { ok: false };
  }
}

/** Re-reads one posting to see whether it still takes applications. */
export async function checkLinkedinPosting(
  jobId: string
): Promise<{ state: 'open' | 'closed' | 'unknown'; description?: string }> {
  const detail = await fetchLinkedinJobDetail(jobId);
  if (!detail.ok) return { state: 'unknown' };
  if (detail.closed) return { state: 'closed' };
  return detail.description ? { state: 'open', description: detail.description } : { state: 'unknown' };
}

/** Most JDs one batch asks for again after LinkedIn refused them, and most roles it saves for a manual check. */
const RETRY_CAP = 80;
const VERIFY_CAP = 40;

/** Waits before each catch-up round for unfinished searches, and the time after which no new one is started. */
const CATCH_UP_WAITS_MS = [10_000, 30_000, 45_000, 60_000];
const CATCH_UP_LIMIT_MS = 6 * 60_000;
/** Total time the first pass may spend cooling down after cut-short searches. */
const FIRST_PASS_COOLDOWN_MS = 3 * 60_000;
/** Pauses the JD reader may take after six refusals in a row, before it gives up on that list. */
const DETAIL_COOLDOWNS = 5;
const DETAIL_COOLDOWN_MS = 30_000;
const CAN_CONTINUE_RE = /^(?:partial|throttled|skipped_rate_limit|network_error|http_5\d\d)$/;

const CREDIT_QUERY_VERTICALS = new Set<string>([
  'retail_consumer',
  'wholesale_corporate',
  'regulatory_ifrs9',
  'portfolio_strategy',
  'model_risk_validation',
]);

export function isCreditQuery(sq: SkillQueryDef): boolean {
  return CREDIT_QUERY_VERTICALS.has(sq.vertical);
}

/** Stable order: title-by-city credit queries, other credit queries, then data/BI. */
export function orderCreditFirst(list: SkillQueryDef[]): SkillQueryDef[] {
  const rank = (sq: SkillQueryDef) => (sq.id.startsWith('CR-') ? 0 : isCreditQuery(sq) ? 1 : 2);
  return [...list].sort((a, b) => rank(a) - rank(b));
}

export interface LinkedinBatchScanResult {
  rows: RawJobInput[];
  queries: QueryStatusRecord[];
  attempted: number;
  ok: number;
  detailsRead: number;
  detailsCached: number;
  detailsFailed: number;
  failedJobIds: string[];
  throttleEvents: number;
  /** Credit JDs that failed to load and were asked for again, and how many of those then loaded. */
  retried: number;
  recovered: number;
  /** Searches cut short in the first pass, and those still unfinished at the end. */
  cutShort: number;
  unfinished: number;
  /** Rows kept only for a manual remote check. */
  toVerify: number;
  dropped: {
    closed: number;
    hybrid: number;
    geo: number;
    noRemote: number;
  };
}

export async function scanLinkedinBatch(options: {
  skillQueries: SkillQueryDef[];
  mode: 'quick' | 'ats' | 'fast' | 'full';
  cachedDetails?: Map<string, CachedLinkedinDetail>;
  priorityJobIds?: string[];
}): Promise<LinkedinBatchScanResult> {
  const { mode, cachedDetails, priorityJobIds } = options;
  const skillQueries = orderCreditFirst(options.skillQueries);
  if (mode === 'ats' || mode === 'fast') {
    return {
      rows: [],
      queries: [],
      attempted: 0,
      ok: 0,
      detailsRead: 0,
      detailsCached: 0,
      detailsFailed: 0,
      failedJobIds: [],
      throttleEvents: 0,
      retried: 0,
      recovered: 0,
      cutShort: 0,
      unfinished: 0,
      toVerify: 0,
      dropped: { closed: 0, hybrid: 0, geo: 0, noRemote: 0 },
    };
  }

  const quickMode = mode === 'quick';
  const windowFor = (sq: SkillQueryDef) =>
    quickMode ? 24 : isCreditQuery(sq) ? CREDIT_MAX_AGE_HOURS : DATA_MAX_AGE_HOURS;
  const maxPagesPerQuery = quickMode ? 2 : 5;

  const queries: QueryStatusRecord[] = [];
  const cardByJobId = new Map<string, LinkedinCard>();
  const detailByJobId = new Map<string, LinkedinDetail>();
  let attempted = 0;
  let ok = 0;
  let throttleEvents = 0;
  let consecutiveThrottles = 0;
  let cooldownResets = 0;
  let searchAborted = false;
  let detailsRead = 0;
  let detailsCached = 0;
  let detailCooldownsLeft = DETAIL_COOLDOWNS;

  // Front-of-queue hydration: hydrate a small batch of previously-unread LinkedIn job IDs
  // before search bursts consume LinkedIn's per-IP rate limit.
  const hydratedDetails: Record<string, LinkedinDetail> = {};
  if (!quickMode && priorityJobIds && priorityJobIds.length > 0) {
    for (const jid of priorityJobIds.slice(0, 12)) {
      if (!/^\d+$/.test(jid) || cachedDetails?.has(jid)) continue;
      const d = await fetchLinkedinJobDetail(jid);
      detailByJobId.set(jid, d);
      if (d.ok) {
        if (d.description) detailsRead += 1;
        hydratedDetails[jid] = d;
      } else if (d.throttled) {
        throttleEvents += 1;
        break;
      }
      await sleep(750 + Math.floor(Math.random() * 450));
    }
  }

  const registerCards = (incoming: LinkedinCard[]) => {
    for (const c of incoming) {
      const existing = cardByJobId.get(c.jobId);
      if (!existing) {
        cardByJobId.set(c.jobId, c);
      } else {
        for (const v of c.via) {
          if (!existing.via.includes(v)) existing.via.push(v);
        }
      }
    }
  };

  const sortNowMs = Date.now();
  const estimateCardAgeHours = (card: LinkedinCard): number => {
    const rel = parseRelativeBounds(card.postedText);
    if (rel) return (rel.low + rel.high) / 2;
    if (card.postedDate) {
      const parsed = Date.parse(card.postedDate);
      if (!Number.isNaN(parsed)) return Math.max(0, (sortNowMs - parsed) / 3_600_000);
    }
    return 9999;
  };

  const rankRelevantCards = (cardsList: LinkedinCard[]): LinkedinCard[] =>
    cardsList
      .filter((c) => RELEVANT_TITLE_RE.test(c.title))
      .filter((c) => !hasHybridOrOnsiteSignal(c.title, c.location, ''))
      .filter((c) => !hasNonIndiaGeoRestriction(c.title, c.location, ''))
      .sort((a, b) => {
        const pDiff = titlePriority(b.title) - titlePriority(a.title);
        if (pDiff !== 0) return pDiff;
        const aRem = hasPositiveRemoteSignal(a.title, a.location, '') ? 1 : 0;
        const bRem = hasPositiveRemoteSignal(b.title, b.location, '') ? 1 : 0;
        if (bRem !== aRem) return bRem - aRem;
        return estimateCardAgeHours(a) - estimateCardAgeHours(b);
      });

  const fetchDetailsForCards = async (targets: LinkedinCard[]) => {
    if (targets.length === 0) return;
    let detailConsecutiveThrottles = 0;
    let detailAborted = false;
    for (const card of targets) {
      if (detailAborted) return;
      if (detailByJobId.get(card.jobId)?.ok) continue;
      // Reuse full archived JD when available instead of burning a detail HTTP request
      const cached = cachedDetails?.get(card.jobId);
      if (cached && cached.description && cached.description.length >= 450) {
        detailByJobId.set(card.jobId, {
          ok: true,
          fromCache: true,
          description: cached.description,
          posted_date: cached.posted_at ?? undefined,
          applicants_text: cached.applicants_text ?? undefined,
          applicants_n: cached.applicants_n ?? null,
          seniority_level: cached.seniority_level ?? undefined,
          employment_type: cached.employment_type ?? undefined,
          industries: cached.industries ?? undefined,
        });
        detailsCached += 1;
        continue;
      }
      const detail = await fetchLinkedinJobDetail(card.jobId);
      detailByJobId.set(card.jobId, detail);
      if (detail.ok) {
        if (detail.description) detailsRead += 1;
        detailConsecutiveThrottles = 0;
      } else if (detail.throttled) {
        throttleEvents += 1;
        detailConsecutiveThrottles += 1;
        if (detailConsecutiveThrottles >= 6) {
          if (detailCooldownsLeft === 0) {
            detailAborted = true;
            return;
          }
          detailCooldownsLeft -= 1;
          detailConsecutiveThrottles = 0;
          await pause(DETAIL_COOLDOWN_MS);
        }
      }
      await sleep(750 + Math.floor(Math.random() * 450));
    }
  };

  // Phase A: every query, credit first so a later rate limit costs data/BI coverage, not credit.
  const pacer = new SearchPacer();
  let cooldownLeftMs = FIRST_PASS_COOLDOWN_MS;
  const nextStartById = new Map<string, { start: number; pagesLeft: number }>();
  const skillsToRun = quickMode ? skillQueries.slice(0, 5) : skillQueries;
  for (const sq of skillsToRun) {
    if (searchAborted) {
      queries.push({
        id: sq.id,
        kind: 'skill',
        label: sq.label,
        vertical: sq.vertical,
        set: sq.set,
        keywords: sq.keywords,
        location: sq.location,
        window_hours: windowFor(sq),
        state: 'skipped_rate_limit',
        returned: 0,
        pages: 0,
        capped: false,
        remote_filter: true,
      });
      continue;
    }

    attempted += 1;
    const res = await fetchLinkedinPaginatedQuery(
      sq.keywords,
      sq.location,
      sq.id,
      windowFor(sq),
      maxPagesPerQuery,
      sq.start_offset ?? 0,
      pacer
    );
    if (res.state === 'ok' || res.state === 'partial') {
      ok += 1;
      consecutiveThrottles = 0;
      // Starting the next search at once would only get that one cut short too.
      if (res.throttled) {
        throttleEvents += 1;
        if (cooldownLeftMs > 0) {
          cooldownLeftMs -= 12_000;
          await pause(12_000);
        }
      }
    } else if (res.throttled) {
      throttleEvents += 1;
      consecutiveThrottles += 1;
      if (consecutiveThrottles === 3) {
        await sleep(8000);
      } else if (consecutiveThrottles >= 6) {
        if (cooldownResets < 2) {
          cooldownResets += 1;
          consecutiveThrottles = 0;
          await sleep(10_000);
        } else {
          searchAborted = true;
        }
      }
    }
    registerCards(res.cards);
    if (res.state === 'partial') {
      nextStartById.set(sq.id, { start: res.nextStart, pagesLeft: Math.max(1, maxPagesPerQuery - res.pages + 1) });
    }
    queries.push({
      id: sq.id,
      kind: 'skill',
      label: sq.label,
      vertical: sq.vertical,
      set: sq.set,
      keywords: sq.keywords,
      location: sq.location,
      window_hours: windowFor(sq),
      state: res.state,
      returned: res.cards.length,
      pages: res.pages,
      capped: res.capped,
      remote_filter: true,
      ...(res.cutBy ? { cut_by: res.cutBy } : {}),
    });
    await sleep(pacer.gapMs);
  }

  // Phase B: read full JDs before more searches use up LinkedIn's per-IP rate limit.
  const skillDetailCap = quickMode ? 35 : 480;
  const skillDetailTargets = rankRelevantCards(Array.from(cardByJobId.values())).slice(0, skillDetailCap);
  await fetchDetailsForCards(skillDetailTargets);

  // Phase C: continue queries that were cut short or skipped, in rounds with longer waits between them.
  // The list is already credit first. A query resumes at the page where it stopped.
  const unfinishedNow = () => queries.filter((q) => CAN_CONTINUE_RE.test(q.state));
  const cutShort = unfinishedNow().length;
  if (!quickMode) {
    const deadline = Date.now() + CATCH_UP_LIMIT_MS;
    for (const waitMs of CATCH_UP_WAITS_MS) {
      const round = unfinishedNow();
      if (round.length === 0 || Date.now() + waitMs > deadline) break;
      await pause(waitMs);
      let resumeThrottles = 0;
      for (const q of round) {
        if (resumeThrottles >= 3 || Date.now() > deadline) break;
        const sq = skillQueries.find((x) => x.id === q.id);
        if (!sq) continue;
        const resumeAt = nextStartById.get(q.id) ?? { start: sq.start_offset ?? 0, pagesLeft: maxPagesPerQuery };
        const res = await fetchLinkedinPaginatedQuery(
          sq.keywords,
          sq.location,
          sq.id,
          windowFor(sq),
          resumeAt.pagesLeft,
          resumeAt.start,
          pacer
        );
        if (res.state === 'ok' || res.state === 'partial') {
          if (q.state !== 'partial') ok += 1; // Partial queries were already counted in Phase A
          resumeThrottles = 0;
          registerCards(res.cards);
          if (res.state === 'partial') {
            nextStartById.set(q.id, { start: res.nextStart, pagesLeft: Math.max(1, resumeAt.pagesLeft - res.pages + 1) });
          }
          q.state = res.state;
          q.returned += res.cards.length;
          q.pages = (q.pages ?? 0) + res.pages;
          q.capped = res.capped;
          q.resumed = true;
          q.cut_by = res.cutBy;
        }
        if (res.throttled) {
          throttleEvents += 1;
          if (res.cards.length === 0) resumeThrottles += 1;
          await pause(12_000);
        }
        await sleep(Math.max(750, pacer.gapMs));
      }
    }
  }

  // Phase D: read JDs for cards not covered in Phase B. Credit JDs that were refused wait for Phase E.
  const relevantCards = rankRelevantCards(Array.from(cardByJobId.values()));
  const remainingTargets = relevantCards
    .filter((c) => {
      const seen = detailByJobId.get(c.jobId);
      return !seen || (!seen.ok && titlePriority(c.title) === 0);
    })
    .slice(0, quickMode ? 10 : 240);
  await fetchDetailsForCards(remainingTargets);

  // Phase E: credit JDs that failed to load. Without the JD a remote role cannot be told from an office one.
  const unreadCredit = () =>
    relevantCards.filter((c) => titlePriority(c.title) > 0 && !detailByJobId.get(c.jobId)?.ok).slice(0, RETRY_CAP);
  let retried = 0;
  let recovered = 0;
  if (!quickMode) {
    for (const cooldownSteps of [4, 8]) {
      const targets = unreadCredit();
      if (targets.length === 0) break;
      retried = Math.max(retried, targets.length);
      for (let i = 0; i < cooldownSteps; i += 1) await sleep(5000);
      await fetchDetailsForCards(targets);
      const loaded = targets.filter((c) => detailByJobId.get(c.jobId)?.ok).length;
      recovered += loaded;
    }
  }

  // One posting counts once, however often it was asked for.
  const failedJobIds = [...detailByJobId.entries()].filter(([, d]) => !d.ok).map(([id]) => id);
  const detailsFailed = failedJobIds.length;

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const rows: RawJobInput[] = [];
  const dropped = { closed: 0, hybrid: 0, geo: 0, noRemote: 0 };
  let toVerify = 0;

  for (const card of relevantCards) {
    const viewUrl = `https://www.linkedin.com/jobs/view/${card.jobId}`;
    if (!isDirectJobUrl(viewUrl)) continue;

    const detail = detailByJobId.get(card.jobId);
    if (detail?.closed) {
      dropped.closed += 1;
      continue;
    }

    const rawDesc = detail?.description || '';
    const effectiveLoc = detail?.applicant_locations && !card.location.toLowerCase().includes(detail.applicant_locations.toLowerCase())
      ? `${card.location || 'Unspecified'}`
      : card.location;
    // Strictly reject any LinkedIn posting with hybrid/onsite/in-office evidence
    if (hasHybridOrOnsiteSignal(card.title, effectiveLoc, rawDesc)) {
      dropped.hybrid += 1;
      continue;
    }
    // Strictly reject any non-India country-restricted remote posting (US/UK/CA/EU-only)
    const geoCheckLoc = detail?.applicant_locations
      ? `${effectiveLoc} (${detail.applicant_locations})`
      : effectiveLoc;
    if (hasNonIndiaGeoRestriction(card.title, geoCheckLoc, rawDesc)) {
      dropped.geo += 1;
      continue;
    }
    // Strictly require positive remote-work proof (title, raw location, full JD, or Schema.org TELECOMMUTE).
    // NEVER forge "Remote · " on LinkedIn cards.
    const telecommuteConfirmed = detail?.telecommute === true;
    const unproven = !telecommuteConfirmed && !hasPositiveRemoteSignal(card.title, card.location, rawDesc);
    if (unproven) {
      const kind = creditTitleKind(card.title);
      const worthChecking = rawDesc
        ? namesNoSpecificPlace(card.location) && (kind === 'credit' || (kind === 'possible' && /\bcredit\b/i.test(rawDesc)))
        : kind !== 'none';
      if (!worthChecking || toVerify >= VERIFY_CAP) {
        dropped.noRemote += 1;
        continue;
      }
    }

    const postedText = detail?.posted_text || card.postedText || 'Recent';
    const rel = parseRelativeBounds(postedText);
    const postedIso = rel
      ? new Date(nowMs - ((rel.low + rel.high) / 2) * 3_600_000).toISOString()
      : detail?.posted_date && !Number.isNaN(Date.parse(detail.posted_date))
        ? new Date(detail.posted_date).toISOString()
        : card.postedDate && !Number.isNaN(Date.parse(card.postedDate))
          ? new Date(card.postedDate).toISOString()
          : nowIso;

    if (isTooOldToCollect((nowMs - Date.parse(postedIso)) / 3_600_000, card.title)) continue;

    const externalApply = detail?.apply_url && isDirectJobUrl(detail.apply_url) ? normalizeSourceUrl(detail.apply_url) : undefined;
    const normViewUrl = normalizeSourceUrl(viewUrl) || viewUrl;
    const finalApplyUrl = externalApply || normViewUrl;
    const fullDesc = rawDesc || `${card.title} at ${card.company} (${card.location || 'Unspecified'}).`;
    const id = canonicalJobId(card.company, card.title, rawDesc, `linkedin:${card.jobId}`);

    if (unproven) toVerify += 1;
    rows.push({
      id,
      ...(unproven ? { remote_hint: 'remote_search' as const } : {}),
      title: decodeHtmlEntities(card.title),
      company: decodeHtmlEntities(card.company),
      location: decodeHtmlEntities(card.location || 'Unspecified'),
      locations: card.location ? [decodeHtmlEntities(card.location)] : [],
      alt_ids: [],
      is_remote_flag: telecommuteConfirmed,
      has_full_jd: Boolean(rawDesc && rawDesc.length >= 120),
      description: fullDesc.slice(0, 16000),
      excerpt: fullDesc.slice(0, 680),
      desc_chars: fullDesc.length,
      posted_at: postedIso,
      precision: rel?.precision ?? 'day',
      posted_source: 'linkedin',
      posted_text: postedText,
      first_seen: nowIso,
      last_seen: nowIso,
      in_latest_scan: true,
      platforms: ['linkedin'],
      ats_only: false,
      new_to_source: true,
      reposted: detail?.reposted ?? false,
      sources: [
        {
          platform: 'linkedin',
          job_id: card.jobId,
          url: normViewUrl,
          posted_text: postedText,
          posted_at: postedIso,
          via: card.via,
          window_hours: card.windowHours,
          reposted: detail?.reposted ?? false,
        },
      ],
      apply_url: finalApplyUrl,
      applicants_text: detail?.applicants_text ?? null,
      applicants_n: detail?.applicants_n ?? null,
      badge: card.badge || null,
      seniority_level: detail?.seniority_level ?? null,
      employment_type: detail?.employment_type ?? null,
      industries: detail?.industries ?? null,
      closed: false,
    });
  }

  return {
    rows,
    queries,
    attempted,
    ok,
    detailsRead,
    detailsCached,
    detailsFailed,
    failedJobIds,
    throttleEvents,
    retried,
    recovered,
    cutShort,
    unfinished: unfinishedNow().length,
    toVerify,
    dropped,
  };
}

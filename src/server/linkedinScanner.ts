import * as cheerio from 'cheerio';
import type {
  EmployerRecord,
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
  normalizeSourceUrl,
  parseRelativeBounds,
  separateHtmlBlockTags,
} from '../scanner/scoring';

const LINKEDIN_SEARCH_API =
  'https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search';
const LINKEDIN_DETAIL_API =
  'https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/';

const RELEVANT_TITLE_RE =
  /credit|risk|model|quant|ifrs|basel|\becl\b|cecl|ccar|scorecard|analytics|analyst|data scien|business intelligence|\bbi\b|power ?bi|powerbi|\bsas\b|\bsql\b|impairment|stress|portfolio|policy|insights|reporting|forecasting|decision scien|data engineer|analytics engineer|bi engineer|bi developer|etl|data warehouse|data platform|big data|pyspark|snowflake|databricks|data architect|sql developer|sas developer|sas programmer|reporting engineer|statistician|econometric|data & ai|data and ai|data ingestion|fabric data|data migration|head of data|director of data|vp of data|credit officer|head of credit|credit underwrit|revops|revenue operations|financial analyst|product analyst|business analyst|marketing analyst|operations analyst|reporting analyst|analytics consultant|data consultant|database engineer|sql server|data governance|data quality|data modeler|data specialist|bi specialist|bi consultant|azure data|gcp data|ml data|ai data|statistical programmer|database administrator|sql dba|data lead|lead data|valuation analyst|reporting, insights|insights & analytics|insights and analytics/i;

const CREDIT_OR_SAS_PRIORITY_RE =
  /credit|ifrs|basel|\becl\b|cecl|scorecard|model risk|model validation|\bsas\b|statistical programmer|underwrit|loss forecast|portfolio risk/i;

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

interface LinkedinDetail {
  description?: string;
  seniority_level?: string;
  employment_type?: string;
  industries?: string;
  applicants_text?: string;
  applicants_n?: number | null;
  posted_text?: string;
  reposted?: boolean;
  apply_url?: string;
  closed?: boolean;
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

function parseDetailHtml(markup: string): LinkedinDetail {
  const $ = cheerio.load(markup || '');
  const out: LinkedinDetail = { ok: true };

  const body = $('.show-more-less-html__markup').first().length
    ? $('.show-more-less-html__markup').first()
    : $('.description__text').first();
  if (body.length) {
    const html = body.html() || '';
    const txt = cleanText(html);
    if (txt) out.description = txt;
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
  startOffset = 0
): Promise<{
  cards: LinkedinCard[];
  state: string;
  pages: number;
  capped: boolean;
  throttled: boolean;
}> {
  const cards: LinkedinCard[] = [];
  const seenIds = new Set<string>();
  let start = Math.max(0, startOffset);
  let pages = 0;
  let capped = false;
  let state = 'ok';
  let throttled = false;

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
        await sleep(3000);
        resp = await liFetch(url);
      }
    } catch {
      state = pages === 0 ? 'network_error' : 'ok';
      break;
    }

    pages += 1;
    if (resp.status === 400 && start > 0) {
      if (pages === 1) state = 'ok';
      break; // LinkedIn returns 400 past the final page
    }
    if (resp.status === 429) {
      state = pages === 1 ? 'throttled' : 'partial';
      throttled = true;
      break;
    }
    if (!resp.ok) {
      state = pages === 1 ? `http_${resp.status}` : 'partial';
      break;
    }

    const html = await resp.text();
    if (looksBlocked(html)) {
      state = pages === 1 ? 'blocked' : 'partial';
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
      await sleep(400);
    }
  }

  return { cards, state, pages, capped, throttled };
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

export interface LinkedinBatchScanResult {
  rows: RawJobInput[];
  queries: QueryStatusRecord[];
  attempted: number;
  ok: number;
  detailsRead: number;
  detailsFailed: number;
  throttleEvents: number;
  dropped: {
    closed: number;
    hybrid: number;
    geo: number;
    noRemote: number;
  };
}

export async function scanLinkedinBatch(options: {
  skillQueries: SkillQueryDef[];
  companyEmployers: EmployerRecord[];
  mode: 'quick' | 'ats' | 'full';
}): Promise<LinkedinBatchScanResult> {
  const { skillQueries, companyEmployers, mode } = options;
  if (mode === 'ats') {
    return {
      rows: [],
      queries: [],
      attempted: 0,
      ok: 0,
      detailsRead: 0,
      detailsFailed: 0,
      throttleEvents: 0,
      dropped: { closed: 0, hybrid: 0, geo: 0, noRemote: 0 },
    };
  }

  const quickMode = mode === 'quick';
  const verticalWindowHours = quickMode ? 24 : 168;
  const verticalMaxPages = quickMode ? 2 : 8;
  const companyWindowHours = 168;
  const companyMaxPages = quickMode ? 1 : 4;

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
  let detailsFailed = 0;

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
        const aCrit = CREDIT_OR_SAS_PRIORITY_RE.test(a.title) ? 1 : 0;
        const bCrit = CREDIT_OR_SAS_PRIORITY_RE.test(b.title) ? 1 : 0;
        if (bCrit !== aCrit) return bCrit - aCrit;
        const aRem = hasPositiveRemoteSignal(a.title, a.location, '') ? 1 : 0;
        const bRem = hasPositiveRemoteSignal(b.title, b.location, '') ? 1 : 0;
        if (bRem !== aRem) return bRem - aRem;
        return estimateCardAgeHours(a) - estimateCardAgeHours(b);
      });

  const fetchDetailsForCards = async (targets: LinkedinCard[]) => {
    if (targets.length === 0) return;
    let detailConsecutiveThrottles = 0;
    let detailAborted = false;
    let nextIdx = 0;
    const workerCount = Math.min(3, targets.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (!detailAborted) {
          const idx = nextIdx;
          nextIdx += 1;
          if (idx >= targets.length) return;
          const card = targets[idx];
          if (detailByJobId.has(card.jobId)) continue;
          const detail = await fetchLinkedinJobDetail(card.jobId);
          detailByJobId.set(card.jobId, detail);
          if (detail.ok) {
            if (detail.description) detailsRead += 1;
            detailConsecutiveThrottles = 0;
          } else {
            detailsFailed += 1;
            if (detail.throttled) {
              throttleEvents += 1;
              detailConsecutiveThrottles += 1;
              if (detailConsecutiveThrottles >= 6) {
                detailAborted = true;
                return;
              }
            }
          }
          await sleep(420);
        }
      })
    );
  };

  // Phase A: Exhaustive paginated vertical & tool queries (f_WT=2, 7d newest-first)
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
        window_hours: verticalWindowHours,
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
      verticalWindowHours,
      verticalMaxPages,
      sq.start_offset ?? 0
    );
    if (res.state === 'ok' || res.state === 'partial') {
      ok += 1;
      consecutiveThrottles = 0;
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
    queries.push({
      id: sq.id,
      kind: 'skill',
      label: sq.label,
      vertical: sq.vertical,
      set: sq.set,
      keywords: sq.keywords,
      location: sq.location,
      window_hours: verticalWindowHours,
      state: res.state,
      returned: res.cards.length,
      pages: res.pages,
      capped: res.capped,
      remote_filter: true,
    });
    await sleep(350);
  }

  // Phase B: IMMEDIATELY read full JDs for Skill-Query cards on a fresh, unthrottled IP
  //          BEFORE company queries consume LinkedIn's per-IP rate limit!
  const skillDetailCap = quickMode ? 35 : 480;
  const skillDetailTargets = rankRelevantCards(Array.from(cardByJobId.values())).slice(0, skillDetailCap);
  await fetchDetailsForCards(skillDetailTargets);

  // Reset soft cooldown before company queries run
  searchAborted = false;
  consecutiveThrottles = 0;

  // Phase C: ALL assigned non-ATS employers + auto-fallback ATS employers (f_WT=2)
  const companyTargets = mode === 'full' ? companyEmployers : [];
  for (const emp of companyTargets) {
    const qid = `C${String(emp.n).padStart(3, '0')}`;
    const kw = emp.linkedin_keywords || `"${emp.query}" (credit OR risk OR analytics OR "data engineer" OR "data analyst" OR "power bi" OR SAS)`;
    // Target India for GCCs, banks, Big 4, NBFCs, risk KPOs & India-focused firms; Worldwide otherwise
    const empLoc =
      ['A', 'B', 'C', 'D', 'E'].includes(emp.category) ||
      /\bindia\b|\bmumbai\b|\bbengaluru\b|\bbangalore\b|\bhyderabad\b|\bpune\b|\bgurugram\b|\bchennai\b|\bnoida\b|\bnbfc\b/i.test(
        `${emp.focus} ${emp.note || ''} ${emp.name}`
      )
        ? 'India'
        : 'Worldwide';
    if (searchAborted) {
      queries.push({
        id: qid,
        kind: 'company',
        label: emp.name,
        employer_id: emp.id,
        keywords: kw,
        location: empLoc,
        mode: 'keyword',
        window_hours: companyWindowHours,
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
      kw,
      empLoc,
      qid,
      companyWindowHours,
      companyMaxPages
    );
    if (res.state === 'ok' || res.state === 'partial') {
      ok += 1;
      consecutiveThrottles = 0;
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
    queries.push({
      id: qid,
      kind: 'company',
      label: emp.name,
      employer_id: emp.id,
      keywords: kw,
      location: empLoc,
      mode: 'keyword',
      window_hours: companyWindowHours,
      state: res.state,
      returned: res.cards.length,
      pages: res.pages,
      capped: res.capped,
      remote_filter: true,
    });
    await sleep(350);
  }

  // Phase C2: Second-pass polite retry for any queries throttled or skipped in Pass 1
  const retryQueue: Array<{
    idx: number;
    qid: string;
    keywords: string;
    location: string;
    windowHours: number;
    maxPages: number;
    startOffset: number;
  }> = [];
  for (let i = 0; i < queries.length; i += 1) {
    const q = queries[i];
    if (q.state === 'throttled' || q.state === 'skipped_rate_limit') {
      const sqDef = q.kind === 'skill' ? skillQueries.find((s) => s.id === q.id) : undefined;
      retryQueue.push({
        idx: i,
        qid: q.id,
        keywords: q.keywords || '',
        location: q.location || 'Worldwide',
        windowHours: q.window_hours || companyWindowHours,
        maxPages: q.kind === 'skill' ? Math.min(4, verticalMaxPages) : Math.min(2, companyMaxPages),
        startOffset: sqDef?.start_offset ?? 0,
      });
    }
  }
  if (retryQueue.length > 0 && mode !== 'quick') {
    await sleep(6000);
    let retryConsecThrottles = 0;
    for (const item of retryQueue.slice(0, 20)) {
      if (!item.keywords) continue;
      if (retryConsecThrottles >= 4) break;
      const res = await fetchLinkedinPaginatedQuery(
        item.keywords,
        item.location,
        item.qid,
        item.windowHours,
        item.maxPages,
        item.startOffset
      );
      if (res.state === 'ok' || res.state === 'partial') {
        ok += 1;
        retryConsecThrottles = 0;
        registerCards(res.cards);
        queries[item.idx] = {
          ...queries[item.idx],
          state: res.state,
          returned: res.cards.length,
          pages: res.pages,
          capped: res.capped,
        };
      } else if (res.throttled) {
        throttleEvents += 1;
        retryConsecThrottles += 1;
      }
      await sleep(750);
    }
  }

  // Phase D: Read full JDs for newly discovered company/retry cards not already fetched in Phase B
  const relevantCards = rankRelevantCards(Array.from(cardByJobId.values()));
  const companyDetailCap = quickMode ? 10 : 140;
  const remainingTargets = relevantCards
    .filter((c) => !detailByJobId.has(c.jobId))
    .slice(0, companyDetailCap);
  await fetchDetailsForCards(remainingTargets);

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const rows: RawJobInput[] = [];
  const dropped = { closed: 0, hybrid: 0, geo: 0, noRemote: 0 };

  for (const card of relevantCards) {
    const viewUrl = `https://www.linkedin.com/jobs/view/${card.jobId}`;
    if (!isDirectJobUrl(viewUrl)) continue;

    const detail = detailByJobId.get(card.jobId);
    if (detail?.closed) {
      dropped.closed += 1;
      continue;
    }

    const rawDesc = detail?.description || '';
    // Strictly reject any LinkedIn posting with hybrid/onsite/in-office evidence
    if (hasHybridOrOnsiteSignal(card.title, card.location, rawDesc)) {
      dropped.hybrid += 1;
      continue;
    }
    // Strictly reject any non-India country-restricted remote posting (US/UK/CA/EU-only)
    if (hasNonIndiaGeoRestriction(card.title, card.location, rawDesc)) {
      dropped.geo += 1;
      continue;
    }
    // Strictly require positive remote-work proof (title, raw location, or full JD).
    // NEVER forge "Remote · " or hardcode is_remote_flag: true on LinkedIn cards.
    if (!hasPositiveRemoteSignal(card.title, card.location, rawDesc)) {
      dropped.noRemote += 1;
      continue;
    }

    const postedText = detail?.posted_text || card.postedText || 'Recent';
    const rel = parseRelativeBounds(postedText);
    const postedIso = rel
      ? new Date(nowMs - ((rel.low + rel.high) / 2) * 3_600_000).toISOString()
      : card.postedDate && !Number.isNaN(Date.parse(card.postedDate))
        ? new Date(card.postedDate).toISOString()
        : nowIso;

    const externalApply = detail?.apply_url && isDirectJobUrl(detail.apply_url) ? normalizeSourceUrl(detail.apply_url) : undefined;
    const normViewUrl = normalizeSourceUrl(viewUrl) || viewUrl;
    const finalApplyUrl = externalApply || normViewUrl;
    const fullDesc = rawDesc || `${card.title} at ${card.company} (${card.location || 'Unspecified'}).`;
    const id = canonicalJobId(card.company, card.title, rawDesc, `linkedin:${card.jobId}`);

    rows.push({
      id,
      title: decodeHtmlEntities(card.title),
      company: decodeHtmlEntities(card.company),
      location: decodeHtmlEntities(card.location || 'Unspecified'),
      locations: card.location ? [decodeHtmlEntities(card.location)] : [],
      alt_ids: [],
      is_remote_flag: false,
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
    detailsFailed,
    throttleEvents,
    dropped,
  };
}

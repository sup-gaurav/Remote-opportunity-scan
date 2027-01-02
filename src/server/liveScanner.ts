import fs from 'node:fs';
import path from 'node:path';
import * as cheerio from 'cheerio';
import type {
  AtsStatusRecord,
  BatchSummaryRecord,
  EmployerRecord,
  PhaseRecord,
  PriorityToolKey,
  QueryStatusRecord,
  RawJobInput,
  RemoteBoardSourceDef,
  RemoteBoardStatusRecord,
  ScanStatus,
  ScoredJobRecord,
  ScoringConfig,
  SiteConfig,
} from '../scanner/types';
import { DEFAULT_SCORING_CONFIG, buildSiteConfig } from '../scanner/config';
import {
  RemoteCreditRiskScorer,
  ageHours,
  bestPostedAndRepost,
  canonicalJobId,
  computeRoleKey,
  decodeHtmlEntities,
  dedupArchiveJobs,
  extractCities,
  hasHybridOrOnsiteSignal,
  hasPositiveRemoteSignal,
  isDirectJobUrl,
  isSyntheticSeedJob,
  nextScheduledRunUtc,
  normalizeSourceUrl,
  parseRelativeBounds,
  pickPrimaryLocation,
  resolveDirectApplyUrl,
  separateHtmlBlockTags,
} from '../scanner/scoring';
import {
  CREDIT_MAX_AGE_HOURS,
  DATA_MAX_AGE_HOURS,
  RELEVANT_TITLE_RE,
  creditTitleKind,
  isTooOldToCollect,
  queryWindowHours,
} from '../scanner/lanes';
import { buildDigestMarkdown, buildSeedDataset, computeFunnel } from '../scanner/seed';
import { portalCoverage, stampLastAnswered } from '../scanner/portalCoverage';
import { type EmailAlertStatus, collectEmailAlerts, emailAlertPhase } from './emailAlerts';
import {
  type CachedLinkedinDetail,
  checkLinkedinPosting,
  scanLinkedinBatch,
} from './linkedinScanner';
import { type PostingCheck, type PostingState, applyOpenChecks, selectOpenChecks } from './openCheck';
import {
  type IndiaFacet,
  detailPriority,
  findIndiaFacet,
  mergeTries,
  needsSecondTry,
} from './workdayPlan';

const ROOT_DIR = process.cwd();
const DATA_DIR = path.resolve(ROOT_DIR, 'data');
const STATE_DIR = path.resolve(ROOT_DIR, 'state');

function safePath(baseDir: string, filename: string): string {
  const clean = path.basename(filename);
  const resolved = path.resolve(baseDir, clean);
  if (!resolved.startsWith(baseDir + path.sep)) {
    throw new Error('Invalid storage path');
  }
  return resolved;
}

function ensureDirs(): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(STATE_DIR, { recursive: true });
}

function readJson<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as T;
  } catch {
    return fallback;
  }
}

function writeJson(filePath: string, data: unknown): void {
  ensureDirs();
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
}

// Strict SSRF hostname allowlist for outbound scanner fetches
const ALLOWED_EXACT_HOSTS = new Set([
  'www.linkedin.com',
  'boards-api.greenhouse.io',
  'api.lever.co',
  'api.smartrecruiters.com',
  'api.ashbyhq.com',
  'www.naukri.com',
  // Established remote job publishing APIs / feeds
  'remotive.com',
  'jobicy.com',
  'himalayas.app',
  'www.workingnomads.com',
  'remoteok.com',
  'weworkremotely.com',
  'www.arbeitnow.com',
  'jobspresso.co',
  'www.realworkfromanywhere.com',
  'nodesk.co',
  'www.getonbrd.com',
  'www.python.org',
  'landing.jobs',
  'hasjob.co',
  'remotefirstjobs.com',
  '4dayweek.io',
  'jobs.workable.com',
  'apply.workable.com',
  'google.serper.dev',
  'api.adzuna.com',
  'jooble.org',
]);

/** The employer's own work-mode field, kept for India roles so it can be weighed against a job board's claim. */
function officeByEmployer(workplace: string, location: string): 'office' | null {
  return WORKPLACE_NON_REMOTE_RE.test(workplace) && INDIA_PLACE_RE.test(location) ? 'office' : null;
}

function isAllowedExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (ALLOWED_EXACT_HOSTS.has(host)) return true;
    if (host.endsWith('.myworkdayjobs.com')) return true;
    if (host.endsWith('.oraclecloud.com')) return true;
    if (host.endsWith('.eightfold.ai')) return true;
    if (host.endsWith('.bamboohr.com')) return true;
    if (host.endsWith('.recruitee.com')) return true;
    return false;
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function safeFetch(
  url: string,
  options: { method?: 'GET' | 'POST'; headers?: Record<string, string>; body?: string; timeoutMs?: number } = {}
): Promise<Response> {
  if (!isAllowedExternalUrl(url)) {
    throw new Error(`Blocked disallowed outbound host: ${url}`);
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 10_000);
  try {
    return await fetch(url, {
      method: options.method ?? 'GET',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        Accept: 'application/json, text/html, application/rss+xml;q=0.9, */*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        ...(options.headers || {}),
      },
      body: options.body,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
}

async function safeFetchWithRetry(
  url: string,
  options: { method?: 'GET' | 'POST'; headers?: Record<string, string>; body?: string; timeoutMs?: number } = {},
  maxRetries = 2
): Promise<Response> {
  let lastResp: Response | null = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const resp = await safeFetch(url, options);
    if (resp.status !== 429 && resp.status !== 503) {
      return resp;
    }
    lastResp = resp;
    if (attempt < maxRetries) {
      await sleep(2500 * (attempt + 1));
    }
  }
  return lastResp!;
}

const WORKPLACE_NON_REMOTE_RE = /hybrid|on[- ]?site|in[- ]?office|in[- ]?person|full[- ]?time\s+office|\bFTO\b/i;
/** Work mode some employers put in the location, e.g. "Bengaluru, India (Fulltime office (FTO))". */
const LOCATION_WORKPLACE_RE = /\s*\(((?:full[- ]?time\s+office|hybrid|remote|work\s+from\s+home)\b[^()]*(?:\([^()]*\)[^()]*)*)\)/i;
const INDIA_PLACE_RE = /\bindia\b|mumbai|bengaluru|bangalore|hyderabad|pune|chennai|gurugram|gurgaon|noida|delhi/i;
const ARCHIVE_SCHEMA = 3;
const LEGACY_POLLUTED_PLATFORMS = new Set([
  'linkedin',
  'workday',
  'oracle',
  'greenhouse',
  'lever',
  'smartrecruiters',
  'ashby',
]);
const REMOTE_BOARD_TITLE_HINT_RE =
  /\banalyst\b|\banalytics\b|\bdata scien|\bquant\b|\bbi\b|\bintelligence\b|\breporting\b|\bdata engineer|\banalytics engineer|\betl\b|\barchitect\b|\bsql\b|\bsas\b|\bpython\b/i;
const REMOTE_BOARD_DESC_CREDIT_RE =
  /credit risk|credit analytics|scorecard|ifrs ?9|basel|\bsas\b|loss forecast|underwriting|model validation|\bcecl\b|\becl\b|power ?bi|\baws\b|\bsql\b|\bpython\b|data analytics|business intelligence|dashboard|\bkpi\b|pyspark|databricks|snowflake|airflow|\bdbt\b|data pipeline|data warehouse|\betl\b|redshift/i;

function isRelevantRemoteBoardJob(title: string, description: string): boolean {
  if (RELEVANT_TITLE_RE.test(title)) return true;
  if (REMOTE_BOARD_TITLE_HINT_RE.test(title) && REMOTE_BOARD_DESC_CREDIT_RE.test(description)) return true;
  return false;
}

function cleanHtmlText(html: string): string {
  if (!html) return '';
  const $ = cheerio.load(separateHtmlBlockTags(html));
  return decodeHtmlEntities($.text()).replace(/\s+/g, ' ').trim();
}

function parseIsoSafe(raw: unknown, fallbackIso: string): string {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw < 10_000_000_000 ? raw * 1000 : raw;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return fallbackIso;
}

async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);

  async function worker() {
    while (true) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx]);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

export interface ArchiveStore {
  schema: number;
  scoring: ScoringConfig;
  auto_schedule_enabled: boolean;
  jobs: Record<string, RawJobInput>;
  status: ScanStatus;
  digest: string;
}

export interface LiveScanProgress {
  running: boolean;
  mode: 'quick' | 'ats' | 'fast' | 'full' | null;
  started_at: string | null;
  current_phase: string;
  completed_steps: number;
  total_steps: number;
  live_observations: number;
  last_error: string | null;
}

export interface BatchScanOutput {
  batch: BatchSummaryRecord;
  observations: RawJobInput[];
  queries: QueryStatusRecord[];
  ats: Record<string, AtsStatusRecord>;
  remote_boards: Record<string, RemoteBoardStatusRecord>;
  linkedin_details?: {
    read: number;
    cached?: number;
    failed: number;
    unread: number;
    retried?: number;
    recovered?: number;
  };
  linkedin_failed_ids?: string[];
  linkedin_throttle_events?: number;
  open_checks?: PostingCheck[];
  /** Only from the batch that reads the alert mailbox. */
  email_alerts?: EmailAlertStatus;
}

export class ScannerRepository {
  private archivePath = safePath(STATE_DIR, 'archive.json');
  private pendingJdPath = safePath(STATE_DIR, 'pending-jd.json');
  private jobsPath = safePath(DATA_DIR, 'jobs.json');
  private statusPath = safePath(DATA_DIR, 'status.json');
  private configPath = safePath(DATA_DIR, 'config.json');
  private store: ArchiveStore;
  public progress: LiveScanProgress = {
    running: false,
    mode: null,
    started_at: null,
    current_phase: 'Idle',
    completed_steps: 0,
    total_steps: 6,
    live_observations: 0,
    last_error: null,
  };

  constructor() {
    ensureDirs();
    const existing = readJson<ArchiveStore | null>(this.archivePath, null);
    if (existing && (existing.schema === ARCHIVE_SCHEMA || existing.schema === 2) && existing.jobs) {
      this.store = existing;
      if (
        existing.schema < ARCHIVE_SCHEMA ||
        existing.scoring?.version !== DEFAULT_SCORING_CONFIG.version
      ) {
        this.store.scoring = JSON.parse(JSON.stringify(DEFAULT_SCORING_CONFIG)) as ScoringConfig;
        this.store.scoring.remote_only = true;
        if (existing.schema < ARCHIVE_SCHEMA) {
          this.migrateFromLegacyRemoteSchema();
          this.store.schema = ARCHIVE_SCHEMA;
        }
      }
      this.purgeInvalidAndSeedJobs();
      this.store.status.next_auto_run = nextScheduledRunUtc().toISOString();
    } else {
      const cfg = buildSiteConfig(DEFAULT_SCORING_CONFIG, true);
      const seeded = buildSeedDataset(cfg);
      this.store = {
        schema: ARCHIVE_SCHEMA,
        scoring: cfg.scoring,
        auto_schedule_enabled: true,
        jobs: {},
        status: {
          ...seeded.status,
          funnel: computeFunnel(
            [],
            0,
            Date.now(),
            cfg.scoring.windows.primary_hours,
            cfg.scoring.windows.secondary_hours
          ),
        },
        digest: buildDigestMarkdown([], seeded.status, cfg),
      };
      this.persist([], cfg);
    }
  }

  private migrateFromLegacyRemoteSchema(): number {
    let removed = 0;
    for (const [id, job] of Object.entries(this.store.jobs)) {
      const fromPollutedSource = (job.platforms || []).some((p) => LEGACY_POLLUTED_PLATFORMS.has(p));
      if (fromPollutedSource || hasHybridOrOnsiteSignal(job.title, job.location, job.description || '')) {
        delete this.store.jobs[id];
        removed += 1;
      }
    }
    return removed;
  }

  private purgeInvalidAndSeedJobs(): number {
    let removed = 0;
    const nowMs = Date.now();
    for (const [id, job] of Object.entries(this.store.jobs)) {
      if (isSyntheticSeedJob(job)) {
        delete this.store.jobs[id];
        removed += 1;
        continue;
      }
      if (
        this.store.scoring.remote_only &&
        hasHybridOrOnsiteSignal(job.title, job.location, job.description || '')
      ) {
        delete this.store.jobs[id];
        removed += 1;
        continue;
      }
      const age = ageHours(job.posted_at, nowMs);
      if (isTooOldToCollect(age, job.title, this.store.scoring)) {
        delete this.store.jobs[id];
        removed += 1;
        continue;
      }
      const direct = resolveDirectApplyUrl(job);
      if (!direct) {
        delete this.store.jobs[id];
        removed += 1;
      } else {
        job.apply_url = direct;
      }
    }
    return removed;
  }

  getConfig(): SiteConfig {
    return buildSiteConfig(this.store.scoring, this.store.auto_schedule_enabled);
  }

  getBootstrap() {
    const config = this.getConfig();
    const scorer = new RemoteCreditRiskScorer(config.scoring, config.employers, config.verticals);
    const nowMs = Date.now();
    const scoredJobs = Object.values(this.store.jobs)
      .map((j) => scorer.score(j, nowMs))
      .sort((a, b) => {
        if (Boolean(a.excluded) !== Boolean(b.excluded)) return a.excluded ? 1 : -1;
        return (b.score?.total ?? 0) - (a.score?.total ?? 0);
      });

    this.store.status.next_auto_run = this.store.auto_schedule_enabled
      ? nextScheduledRunUtc(new Date(nowMs)).toISOString()
      : null;
    this.store.status.auto_schedule_enabled = this.store.auto_schedule_enabled;

    return {
      config,
      status: this.store.status,
      jobs: scoredJobs,
      generated_at: new Date(nowMs).toISOString(),
      digest_markdown: this.store.digest,
    };
  }

  private persist(scoredJobs: ScoredJobRecord[], config: SiteConfig): void {
    const generatedAt = new Date().toISOString();
    // Keep full 16KB JDs in state/archive.json for accurate offline --rescore,
    // while keeping published payloads compact for fast GitHub Pages loads.
    const publishedJobs = scoredJobs.map((j) => {
      const desc = j.description || '';
      const limit = j.excluded ? 1200 : 12000;
      if (desc.length <= limit) return j;
      return {
        ...j,
        description: desc.slice(0, limit),
        desc_chars: j.desc_chars ?? desc.length,
      };
    });
    writeJson(this.archivePath, this.store);
    writeJson(this.jobsPath, { generated_at: generatedAt, jobs: publishedJobs });
    writeJson(this.statusPath, this.store.status);
    writeJson(this.configPath, config);

    // Also emit static bootstrap bundle for GitHub Pages hosting
    const publicDataDir = path.resolve(ROOT_DIR, 'public', 'data');
    fs.mkdirSync(publicDataDir, { recursive: true });
    writeJson(safePath(publicDataDir, 'bootstrap.json'), {
      config,
      status: this.store.status,
      jobs: publishedJobs,
      generated_at: generatedAt,
      digest_markdown: this.store.digest,
    });
  }

  setAutoSchedule(enabled: boolean): ScanStatus {
    this.store.auto_schedule_enabled = enabled;
    this.store.status.auto_schedule_enabled = enabled;
    this.store.status.next_auto_run = enabled ? nextScheduledRunUtc().toISOString() : null;
    const bootstrap = this.getBootstrap();
    this.persist(bootstrap.jobs, bootstrap.config);
    return this.store.status;
  }

  updateScoringAndRescore(patch: {
    remote_only?: boolean;
    tool_points?: Partial<Record<PriorityToolKey, number>>;
    threshold?: number;
    credit_threshold?: number;
  }) {
    const nextScoring: ScoringConfig = JSON.parse(JSON.stringify(this.store.scoring));
    if (typeof patch.remote_only === 'boolean') {
      nextScoring.remote_only = patch.remote_only;
    }
    if (typeof patch.threshold === 'number' && patch.threshold >= 30 && patch.threshold <= 90) {
      nextScoring.threshold = Math.round(patch.threshold);
    }
    if (
      nextScoring.credit_lane &&
      typeof patch.credit_threshold === 'number' &&
      patch.credit_threshold >= 30 &&
      patch.credit_threshold <= 90
    ) {
      nextScoring.credit_lane.threshold = Math.round(patch.credit_threshold);
    }
    if (patch.tool_points) {
      let sum = 0;
      for (const tool of nextScoring.tool_priority) {
        const val = patch.tool_points[tool.key];
        if (typeof val === 'number' && val >= 0 && val <= 15) {
          tool.points = Math.round(val);
        }
        sum += tool.points;
      }
      if (sum > 0) {
        nextScoring.weights.tools = sum;
      }
    }
    this.store.scoring = nextScoring;
    return this.rescore();
  }

  private dedupArchive(touched?: Set<string>) {
    const res = dedupArchiveJobs(this.store.jobs, touched);
    this.store.jobs = res.jobs;
    return res;
  }

  rescore() {
    const beforeCount = Object.keys(this.store.jobs).length;
    const purged = this.purgeInvalidAndSeedJobs();
    const dedup = this.dedupArchive();
    const nowMs = Date.now();
    const config = this.getConfig();
    const scorer = new RemoteCreditRiskScorer(config.scoring, config.employers, config.verticals);
    const scoredJobs = Object.values(this.store.jobs)
      .map((j) => scorer.score(j, nowMs))
      .sort((a, b) => {
        if (Boolean(a.excluded) !== Boolean(b.excluded)) return a.excluded ? 1 : -1;
        return (b.score?.total ?? 0) - (a.score?.total ?? 0);
      });

    this.store.status.funnel = computeFunnel(
      scoredJobs,
      this.store.status.funnel.observations,
      nowMs,
      config.scoring.windows.primary_hours,
      config.scoring.windows.secondary_hours
    );
    this.store.status.rescored_at = new Date(nowMs).toISOString();
    this.store.digest = buildDigestMarkdown(scoredJobs, this.store.status, config);
    this.persist(scoredJobs, config);
    const qualified = scoredJobs.filter((j) => !j.excluded && !j.closed && j.score);
    const rescore_stats = {
      archive_before: beforeCount,
      purged_invalid_or_stale: purged,
      duplicates_collapsed: dedup.mergedCount,
      archive_after: Object.keys(this.store.jobs).length,
      reposted_total: scoredJobs.filter((j) => j.reposted).length,
      reposted_qualified: qualified.filter((j) => j.reposted).length,
      multi_city_total: scoredJobs.filter((j) => (j.cities?.length ?? 0) > 1).length,
      qualified_total: qualified.length,
    };
    return { ...this.getBootstrap(), rescore_stats };
  }

  // =========================================================================
  // 6 LIVE ATS ADAPTERS (Workday, Oracle HCM, Greenhouse, Lever, SmartRecruiters, Ashby)
  // =========================================================================

  private async fetchWorkday(
    emp: EmployerRecord,
    quickMode = false
  ): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const host = emp.ats?.host;
    const site = emp.ats?.site;
    if (!host || !site) return { rows: [], state: 'no_adapter' };
    const cleanHost = host.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    const tenant = cleanHost.split('.')[0];
    const root = `https://${cleanHost}/wday/cxs/${encodeURIComponent(tenant)}/${encodeURIComponent(site)}`;
    const wdHeaders: Record<string, string> = {
      Accept: 'application/json',
      Origin: `https://${cleanHost}`,
      Referer: `https://${cleanHost}/${site}`,
    };

    // Best-effort session warm-up to obtain cookies / CSRF token for Workday tenants that 429 cookieless POSTs
    try {
      const warmResp = await safeFetch(`https://${cleanHost}/${site}`, {
        method: 'GET',
        headers: {
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
        timeoutMs: 6000,
      });
      const getSetCookie = (warmResp.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
      const rawCookies: string[] =
        typeof getSetCookie === 'function'
          ? getSetCookie.call(warmResp.headers)
          : warmResp.headers.get('set-cookie')
            ? [warmResp.headers.get('set-cookie')!]
            : [];
      if (rawCookies.length > 0) {
        const pairs = rawCookies
          .map((c) => c.split(';')[0]?.trim())
          .filter((p): p is string => Boolean(p && p.includes('=')));
        if (pairs.length > 0) {
          wdHeaders.Cookie = pairs.join('; ');
          const csrfPair = pairs.find((p) => p.toUpperCase().startsWith('CALYPSO_CSRF_TOKEN='));
          if (csrfPair) {
            wdHeaders['X-CALYPSO-CSRF-TOKEN'] = csrfPair.slice(csrfPair.indexOf('=') + 1);
          }
        }
      }
    } catch {
      // Warm-up is best-effort; proceed with standard CXS headers
    }

    const seenPaths = new Set<string>();
    const pending: Array<{
      title: string;
      loc: string;
      extPath: string;
      postedText: string;
      reqId: string;
      remoteType: string;
      india: boolean;
    }> = [];
    let lastError: string | undefined;
    let okResponses = 0;
    let rateLimited = false;
    let blockedSearches = 0;
    let indiaFacet: IndiaFacet | null = null;
    let hasLocationFacets = false;

    interface WorkdaySearchPage {
      total?: number;
      jobPostings?: Array<Record<string, unknown>>;
      facets?: unknown;
    }

    const searchPage = async (
      searchText: string,
      offset: number,
      appliedFacets: Record<string, string[]>
    ): Promise<WorkdaySearchPage | null> => {
      const resp = await safeFetchWithRetry(
        `${root}/jobs`,
        {
          method: 'POST',
          headers: { ...wdHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({ appliedFacets, limit: 20, offset, searchText }),
          timeoutMs: 11_000,
        },
        2
      );
      if (!resp.ok) {
        lastError = `HTTP ${resp.status}`;
        if (resp.status === 429) {
          // Workday's Cloudflare front answers unwanted automated traffic with a 429 challenge page.
          if (resp.headers.get('cf-mitigated') === 'challenge') lastError = 'refused by bot check';
          rateLimited = true;
          blockedSearches += 1;
        }
        return null;
      }
      okResponses += 1;
      const page = (await resp.json()) as WorkdaySearchPage;
      if (!indiaFacet && Object.keys(appliedFacets).length === 0) {
        const found = findIndiaFacet(page.facets);
        indiaFacet = found.facet;
        hasLocationFacets = hasLocationFacets || found.hasLocationFacets;
      }
      return page;
    };

    const collect = (postings: Array<Record<string, unknown>>, india: boolean) => {
      for (const post of postings) {
        const extPath = String(post.externalPath || '');
        if (!extPath) continue;
        if (seenPaths.has(extPath)) {
          // Seen first in an unfiltered search; the India filter now proves it is open to India.
          const known = india ? pending.find((p) => p.extPath === extPath) : undefined;
          if (known) known.india = true;
          continue;
        }
        seenPaths.add(extPath);
        const title = String(post.title || '');
        if (!RELEVANT_TITLE_RE.test(title)) continue;
        const bullets = Array.isArray(post.bulletFields) ? post.bulletFields : [];
        pending.push({
          title,
          loc: String(post.locationsText || ''),
          extPath,
          postedText: String(post.postedOn || 'Recent'),
          reqId: String(bullets[0] || extPath.split('_').pop() || extPath),
          remoteType: String(post.remoteType || ''),
          india,
        });
      }
    };

    // A block often covers one request, not the tenant. Once a tenant has answered, later searches are
    // still tried, up to 3 blocked ones. A tenant that never answered waits for the second try.
    const givenUp = () => blockedSearches >= 3 || (rateLimited && okResponses === 0);
    const runSearch = async (
      searchText: string,
      maxPages: number,
      applied: Record<string, string[]>,
      india: boolean,
      onlyIfTotalUpTo = Infinity
    ): Promise<boolean> => {
      for (let page = 0; page < maxPages && !givenUp(); page += 1) {
        const offset = page * 20;
        const data = await searchPage(searchText, offset, applied);
        if (!data) {
          if (!givenUp()) await sleep(4000);
          return false;
        }
        const postings = data.jobPostings || [];
        collect(postings, india);
        await sleep(1200);
        if (page === 0 && (data.total ?? 0) > onlyIfTotalUpTo) return false;
        if (postings.length < 20 || (typeof data.total === 'number' && data.total > 0 && offset + 20 >= data.total)) return true;
      }
      return !givenUp();
    };

    // The first answer may be the only one, so it collects credit roles and also gives the tenant's
    // own India filter id. Everything after it runs credit first, India first.
    const analyticsTerms = ['data analytics', 'data engineer', 'data analyst', 'business intelligence', 'power bi', 'data scientist'];
    if (quickMode) {
      await runSearch('remote credit risk', 1, {}, false);
    } else {
      await runSearch('credit risk', 1, {}, false);
      if (!indiaFacet) await runSearch(analyticsTerms[0], 1, {}, false);
      // The variable is assigned inside searchPage, which TypeScript cannot follow.
      const india = indiaFacet as IndiaFacet | null;
      if (india) {
        await runSearch('credit risk', 3, india.applied, true);
        // Up to 120 India roles are read as one list, which takes fewer requests than the keyword searches.
        const readAll = await runSearch('', 6, india.applied, true, 120);
        if (!readAll) {
          for (const term of ['lending', 'risk analytics', ...analyticsTerms]) await runSearch(term, 1, india.applied, true);
        }
      }
      await runSearch('remote credit risk', 2, {}, false);
      // A tenant that lists its locations but not India has nothing for the India-only terms.
      if (!india && !hasLocationFacets) {
        for (const term of ['risk analytics', ...analyticsTerms.slice(1)]) await runSearch(term, 1, {}, false);
      }
    }

    if (okResponses === 0) {
      if (rateLimited) return { rows: [], state: 'throttled', error: lastError };
      return { rows: [], state: lastError ? 'error' : 'unexpected_response', error: lastError };
    }

    pending.sort((a, b) => detailPriority(b) - detailPriority(a));

    const rows: RawJobInput[] = [];
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const detailLimit = quickMode ? 3 : 25;
    let detailsTried = 0;
    let detailsBlocked = false;

    for (let i = 0; i < pending.length; i += 1) {
      const item = pending[i];
      let desc = '';
      let remoteType = item.remoteType;
      let loc = item.loc;
      let postedIso = nowIso;
      let precision: 'hour' | 'day' | 'coarse' = 'day';
      // "Posted 30+ Days Ago" has no upper bound, so it needs the start date from the JD.
      let ageUnbounded = /\d\+\s*day/i.test(item.postedText);
      const directWdUrl = `https://${cleanHost}/${site}${item.extPath}`;
      let url = directWdUrl;

      const rel = parseRelativeBounds(item.postedText);
      if (rel) {
        postedIso = new Date(nowMs - ((rel.low + rel.high) / 2) * 3_600_000).toISOString();
        precision = rel.precision;
      }

      // Spend JD reads only on roles that could still qualify.
      const worthReading =
        !WORKPLACE_NON_REMOTE_RE.test(remoteType) && !isTooOldToCollect(ageHours(postedIso, nowMs), item.title);
      if (worthReading && !detailsBlocked && detailsTried < detailLimit) {
        detailsTried += 1;
        try {
          if (detailsTried > 1) await sleep(350);
          const dResp = await safeFetchWithRetry(
            `${root}${item.extPath}`,
            { headers: wdHeaders, timeoutMs: 8500 },
            1
          );
          if (dResp.status === 429) detailsBlocked = true;
          if (dResp.ok) {
            const dJson = (await dResp.json()) as { jobPostingInfo?: Record<string, unknown> };
            const info = dJson.jobPostingInfo || {};
            if (info.jobDescription) desc = cleanHtmlText(String(info.jobDescription));
            if (info.remoteType) remoteType = String(info.remoteType);
            if (info.location) loc = String(info.location);
            if (typeof info.externalUrl === 'string' && isDirectJobUrl(info.externalUrl)) {
              url = info.externalUrl;
            }
            if (typeof info.startDate === 'string' && info.startDate) {
              postedIso = parseIsoSafe(info.startDate, postedIso);
              precision = 'day';
              ageUnbounded = false;
            }
          }
        } catch {
          // Detail fetch is best-effort enrichment
        }
      }

      const wdAge = ageHours(postedIso, nowMs);
      if (ageUnbounded || isTooOldToCollect(wdAge, item.title)) continue;
      const finalApplyUrl = isDirectJobUrl(url) ? url : isDirectJobUrl(directWdUrl) ? directWdUrl : null;
      if (!finalApplyUrl) continue;

      // The India filter proves the role is open to India even when the text says "2 Locations".
      if (item.india && !/\bindia\b/i.test(loc)) loc = /^\d+ locations?$/i.test(loc.trim()) || !loc ? 'India' : `${loc}, India`;

      const wdNonRemote =
        WORKPLACE_NON_REMOTE_RE.test(remoteType) ||
        hasHybridOrOnsiteSignal(item.title, loc, desc);
      const wdPositiveRemote =
        /\bremote\b/i.test(remoteType) ||
        hasPositiveRemoteSignal(item.title, loc, desc);
      const isRemote = wdPositiveRemote && !wdNonRemote;
      const finalDesc = desc || `${item.title} at ${emp.name}. Location: ${loc || 'Unspecified'}.`;
      const id = canonicalJobId(emp.name, item.title, finalDesc, `workday:${item.reqId}`);
      rows.push({
        id,
        title: decodeHtmlEntities(item.title),
        company: emp.name,
        location: isRemote && !/\bremote\b/i.test(loc) ? `Remote · ${loc || 'Global'}` : loc || 'Unspecified',
        is_remote_flag: isRemote,
        description: finalDesc.slice(0, 16000),
        excerpt: finalDesc.slice(0, 680),
        desc_chars: finalDesc.length,
        posted_at: postedIso,
        precision,
        posted_source: 'workday',
        posted_text: item.postedText || 'ATS live feed',
        first_seen: nowIso,
        last_seen: nowIso,
        in_latest_scan: true,
        platforms: ['workday'],
        ats_only: true,
        new_to_source: true,
        employer_workplace: officeByEmployer(remoteType, loc),
        sources: [{ platform: 'workday', job_id: item.reqId, url: finalApplyUrl, via: [`ats:${emp.id}`], posted_at: postedIso }],
        apply_url: finalApplyUrl,
      });
    }

    return { rows, state: rateLimited ? 'partial' : 'ok', error: rateLimited ? lastError : undefined };
  }

  private async fetchOracle(
    emp: EmployerRecord,
    quickMode = false
  ): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const rawHost = emp.ats?.host;
    const site = emp.ats?.site;
    if (!rawHost || !site) return { rows: [], state: 'no_adapter' };
    const baseHost = rawHost.startsWith('https://') ? rawHost.replace(/\/+$/, '') : `https://${rawHost.replace(/^http:\/\//i, '').replace(/\/+$/, '')}`;
    const terms = quickMode
      ? ['remote credit risk']
      : ['remote credit risk', 'credit risk', 'lending', 'risk analytics', 'model validation', 'data analytics', 'data engineer', 'data analyst', 'business intelligence', 'power bi', 'data scientist'];

    const found: Array<{ rid: string; title: string; loc: string; workplace: string; shortDesc: string; postedIso: string }> = [];
    const seenIds = new Set<string>();
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let okResponses = 0;
    let lastError: string | undefined;
    let rateLimited = false;

    for (const term of terms) {
      const finderParts = [
        `siteNumber=${site}`,
        'limit=50',
        `keyword="${term}"`,
        'sortBy=POSTING_DATES_DESC',
      ];
      if (emp.ats?.location_id) {
        finderParts.push(`locationId=${emp.ats.location_id}`);
      }
      const params = new URLSearchParams({
        onlyData: 'true',
        expand: 'requisitionList.secondaryLocations',
        finder: `findReqs;${finderParts.join(',')}`,
      });
      const resp = await safeFetch(
        `${baseHost}/hcmRestApi/resources/latest/recruitingCEJobRequisitions?${params.toString()}`,
        { timeoutMs: 10_000 }
      );
      if (!resp.ok) {
        lastError = `HTTP ${resp.status}`;
        if (resp.status === 429) {
          rateLimited = true;
          break; // Keep what earlier terms returned
        }
        continue;
      }
      okResponses += 1;
      const data = (await resp.json()) as {
        items?: Array<{ requisitionList?: Array<Record<string, unknown>> }>;
      };
      const reqList = data.items?.[0]?.requisitionList || [];
      for (const req of reqList) {
        const rid = String(req.Id || '');
        if (!rid || seenIds.has(rid)) continue;
        seenIds.add(rid);
        const title = String(req.Title || '');
        if (!RELEVANT_TITLE_RE.test(title)) continue;
        const rawLoc = String(req.PrimaryLocation || '');
        const loc = rawLoc.replace(LOCATION_WORKPLACE_RE, '');
        const workplace = String(req.WorkplaceType || req.WorkplaceTypeCode || '') || rawLoc.match(LOCATION_WORKPLACE_RE)?.[1] || '';
        const shortDesc = cleanHtmlText(String(req.ShortDescriptionStr || ''));
        const postedIso = parseIsoSafe(req.PostedDate, nowIso);
        const oraAge = ageHours(postedIso, nowMs);
        if (isTooOldToCollect(oraAge, title)) continue;
        found.push({ rid, title, loc, workplace, shortDesc, postedIso });
      }
    }

    if (okResponses === 0) {
      if (rateLimited) return { rows: [], state: 'throttled', error: lastError };
      return { rows: [], state: lastError ? 'error' : 'unexpected_response', error: lastError };
    }

    // The search returns only a one-line summary, so read full JDs: India, remote and credit first.
    found.sort(
      (a, b) =>
        detailPriority({ ...b, remoteType: b.workplace }) - detailPriority({ ...a, remoteType: a.workplace })
    );
    const rows: RawJobInput[] = [];
    const detailLimit = quickMode ? 3 : 40;
    let detailsTried = 0;
    let detailsBlocked = false;
    for (const item of found) {
      const { rid, title, loc, postedIso } = item;
      let workplace = item.workplace;
      let desc = item.shortDesc;
      if (!detailsBlocked && detailsTried < detailLimit && !WORKPLACE_NON_REMOTE_RE.test(workplace)) {
        detailsTried += 1;
        const detail = await this.fetchOracleDetail(baseHost, site, rid);
        if (detail.throttled) detailsBlocked = true;
        if (detail.description.length > desc.length) desc = detail.description;
        if (detail.workplace) workplace = detail.workplace;
        await sleep(250);
      }
      const isRemote =
        (/\bremote\b/i.test(workplace) || hasPositiveRemoteSignal(title, loc, desc)) &&
        !WORKPLACE_NON_REMOTE_RE.test(workplace) &&
        !hasHybridOrOnsiteSignal(title, loc, desc);
      const url = `${baseHost}/hcmUI/CandidateExperience/en/sites/${encodeURIComponent(site)}/job/${encodeURIComponent(rid)}`;
      if (!isDirectJobUrl(url)) continue;
      const finalDesc = desc || `${title} at ${emp.name}. Location: ${loc || 'Unspecified'}.`;
      const id = canonicalJobId(emp.name, title, finalDesc, `oracle:${rid}`);
      rows.push({
        id,
        title: decodeHtmlEntities(title),
        company: emp.name,
        location: isRemote && !/\bremote\b/i.test(loc) ? `Remote · ${loc || 'Global'}` : loc || 'Unspecified',
        is_remote_flag: isRemote,
        description: finalDesc.slice(0, 16000),
        excerpt: finalDesc.slice(0, 680),
        desc_chars: finalDesc.length,
        posted_at: postedIso,
        precision: 'day',
        posted_source: 'oracle',
        posted_text: 'ATS live feed',
        first_seen: nowIso,
        last_seen: nowIso,
        in_latest_scan: true,
        platforms: ['oracle'],
        ats_only: true,
        new_to_source: true,
        employer_workplace: officeByEmployer(workplace, loc),
        sources: [{ platform: 'oracle', job_id: rid, url, via: [`ats:${emp.id}`], posted_at: postedIso }],
        apply_url: url,
      });
    }
    return { rows, state: rateLimited ? 'partial' : 'ok', error: rateLimited ? lastError : undefined };
  }

  private async fetchOracleDetail(
    baseHost: string,
    site: string,
    rid: string
  ): Promise<{ description: string; workplace: string; throttled: boolean; missing: boolean }> {
    const none = { description: '', workplace: '', throttled: false, missing: false };
    try {
      const params = new URLSearchParams({
        expand: 'all',
        onlyData: 'true',
        finder: `ById;Id="${rid}",siteNumber=${site}`,
      });
      const resp = await safeFetch(
        `${baseHost}/hcmRestApi/resources/latest/recruitingCEJobRequisitionDetails?${params.toString()}`,
        { timeoutMs: 9000 }
      );
      if (!resp.ok) return { ...none, throttled: resp.status === 429, missing: resp.status === 404 || resp.status === 410 };
      const data = (await resp.json()) as { items?: Array<Record<string, unknown>> };
      if (!Array.isArray(data.items)) return none;
      const info = data.items[0];
      if (!info) return { ...none, missing: true };
      return {
        ...none,
        description: cleanHtmlText(
          ['ExternalDescriptionStr', 'ExternalResponsibilitiesStr', 'ExternalQualificationsStr']
            .map((k) => String(info[k] || ''))
            .filter(Boolean)
            .join(' ')
        ),
        workplace: String(info.WorkplaceType || info.WorkplaceTypeCode || ''),
      };
    } catch {
      return none; // The summary from the search is kept
    }
  }

  private async fetchGreenhouse(emp: EmployerRecord): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const board = emp.ats?.board;
    if (!board) return { rows: [], state: 'no_adapter' };
    const resp = await safeFetch(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(board)}/jobs?content=true`, {
      timeoutMs: 9000,
    });
    if (!resp.ok) return { rows: [], state: resp.status === 429 ? 'throttled' : `http_${resp.status}`, error: `HTTP ${resp.status}` };
    const data = (await resp.json()) as { jobs?: Array<Record<string, unknown>> };
    const rows: RawJobInput[] = [];
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    for (const job of data.jobs || []) {
      const title = decodeHtmlEntities(String(job.title || ''));
      const loc = String((job.location as { name?: string } | undefined)?.name || '');
      const content = cleanHtmlText(String(job.content || ''));
      if (!isRelevantRemoteBoardJob(title, content)) continue;
      const postedIso = typeof job.first_published === 'string' ? job.first_published : typeof job.updated_at === 'string' ? job.updated_at : nowIso;
      const ghAge = ageHours(postedIso, nowMs);
      if (isTooOldToCollect(ghAge, title)) continue;
      const isRemote =
        hasPositiveRemoteSignal(title, loc, content) &&
        !hasHybridOrOnsiteSignal(title, loc, content);
      const url = typeof job.absolute_url === 'string' ? job.absolute_url : '';
      if (!isDirectJobUrl(url)) continue;
      const id = canonicalJobId(emp.name, title, content, `greenhouse:${String(job.id || '')}`);
      rows.push({
        id,
        title,
        company: emp.name,
        location: loc || (isRemote ? 'Remote' : 'Unspecified'),
        is_remote_flag: isRemote,
        description: content.slice(0, 16000),
        excerpt: content.slice(0, 680),
        desc_chars: content.length,
        posted_at: postedIso,
        precision: 'hour',
        posted_source: 'greenhouse',
        posted_text: 'ATS live feed',
        first_seen: nowIso,
        last_seen: nowIso,
        in_latest_scan: true,
        platforms: ['greenhouse'],
        ats_only: true,
        new_to_source: true,
        sources: [{ platform: 'greenhouse', job_id: String(job.id || id), url, via: [`ats:${emp.id}`], posted_at: postedIso }],
        apply_url: url,
      });
    }
    return { rows, state: 'ok' };
  }

  private async fetchLever(emp: EmployerRecord): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const company = emp.ats?.company;
    if (!company) return { rows: [], state: 'no_adapter' };
    const resp = await safeFetch(`https://api.lever.co/v0/postings/${encodeURIComponent(company)}?mode=json`, {
      timeoutMs: 9000,
    });
    if (!resp.ok) return { rows: [], state: resp.status === 429 ? 'throttled' : `http_${resp.status}`, error: `HTTP ${resp.status}` };
    const items = (await resp.json()) as Array<Record<string, unknown>>;
    const rows: RawJobInput[] = [];
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    for (const job of Array.isArray(items) ? items : []) {
      const title = decodeHtmlEntities(String(job.text || ''));
      const created = typeof job.createdAt === 'number' ? new Date(job.createdAt).toISOString() : nowIso;
      const lvAge = ageHours(created, nowMs);
      if (isTooOldToCollect(lvAge, title)) continue;
      const cats = (job.categories as { location?: string } | undefined) || {};
      const loc = String(cats.location || '');
      const workplace = String(job.workplaceType || '');
      const desc = cleanHtmlText(`${job.descriptionPlain || ''} ${job.additionalPlain || ''}`);
      if (!isRelevantRemoteBoardJob(title, desc)) continue;
      const lvNonRemote =
        WORKPLACE_NON_REMOTE_RE.test(workplace) ||
        hasHybridOrOnsiteSignal(title, loc, desc);
      const lvPositiveRemote =
        workplace.toLowerCase() === 'remote' ||
        hasPositiveRemoteSignal(title, loc, desc);
      const isRemote = lvPositiveRemote && !lvNonRemote;
      const hostedUrl = typeof job.hostedUrl === 'string' && isDirectJobUrl(job.hostedUrl) ? job.hostedUrl : '';
      const applyUrl = typeof job.applyUrl === 'string' && isDirectJobUrl(job.applyUrl) ? job.applyUrl : '';
      const finalUrl = applyUrl || hostedUrl;
      if (!finalUrl) continue;
      const id = canonicalJobId(emp.name, title, desc, `lever:${String(job.id || '')}`);
      rows.push({
        id,
        title,
        company: emp.name,
        location: isRemote && !/\bremote\b/i.test(loc) ? `Remote · ${loc || 'Global'}` : loc || 'Unspecified',
        is_remote_flag: isRemote,
        description: desc.slice(0, 16000),
        excerpt: desc.slice(0, 680),
        desc_chars: desc.length,
        posted_at: created,
        precision: 'hour',
        posted_source: 'lever',
        posted_text: 'ATS live feed',
        first_seen: nowIso,
        last_seen: nowIso,
        in_latest_scan: true,
        platforms: ['lever'],
        ats_only: true,
        new_to_source: true,
        sources: [{ platform: 'lever', job_id: String(job.id || id), url: hostedUrl || finalUrl, via: [`ats:${emp.id}`], posted_at: created }],
        apply_url: finalUrl,
      });
    }
    return { rows, state: 'ok' };
  }

  private async fetchSmartRecruiters(emp: EmployerRecord): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const company = emp.ats?.company;
    if (!company) return { rows: [], state: 'no_adapter' };
    const terms = ['credit risk', 'risk analytics', 'credit analytics', 'model validation', 'data analytics', 'data engineer', 'data analyst', 'business intelligence', 'power bi', 'data scientist'];
    const seen = new Set<string>();
    const pending: Array<Record<string, unknown>> = [];
    let okResponses = 0;
    let lastError: string | undefined;

    for (const term of terms) {
      const resp = await safeFetch(
        `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(company)}/postings?q=${encodeURIComponent(term)}&limit=50`,
        { timeoutMs: 8500 }
      );
      if (!resp.ok) {
        lastError = `HTTP ${resp.status}`;
        if (resp.status === 429) return { rows: [], state: 'throttled', error: lastError };
        continue;
      }
      okResponses += 1;
      const data = (await resp.json()) as { content?: Array<Record<string, unknown>> };
      for (const job of data.content || []) {
        const jid = String(job.id || '');
        if (!jid || seen.has(jid)) continue;
        const title = String(job.name || '');
        if (!RELEVANT_TITLE_RE.test(title)) continue;
        seen.add(jid);
        pending.push(job);
      }
    }

    if (okResponses === 0) {
      return { rows: [], state: lastError ? 'error' : 'unexpected_response', error: lastError };
    }

    // Prioritize India, remote, and credit roles before capping detail fetches at 50
    pending.sort((a, b) => {
      const locA = (a.location as { city?: string; country?: string; remote?: boolean; hybrid?: boolean } | undefined) || {};
      const locB = (b.location as { city?: string; country?: string; remote?: boolean; hybrid?: boolean } | undefined) || {};
      const scoreA = detailPriority({
        title: String(a.name || ''),
        loc: [locA.city, locA.country].filter(Boolean).join(', '),
        remoteType: locA.hybrid ? 'Hybrid' : locA.remote ? 'Remote' : '',
      });
      const scoreB = detailPriority({
        title: String(b.name || ''),
        loc: [locB.city, locB.country].filter(Boolean).join(', '),
        remoteType: locB.hybrid ? 'Hybrid' : locB.remote ? 'Remote' : '',
      });
      return scoreB - scoreA;
    });

    const rows: RawJobInput[] = [];
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    for (let i = 0; i < pending.length; i += 1) {
      const job = pending[i];
      const postedIso = typeof job.releasedDate === 'string' ? job.releasedDate : nowIso;
      const srAge = ageHours(postedIso, nowMs);
      const title = decodeHtmlEntities(String(job.name || ''));
      if (isTooOldToCollect(srAge, title)) continue;
      const locObj =
        (job.location as { city?: string; country?: string; remote?: boolean; hybrid?: boolean } | undefined) || {};
      const place = [locObj.city, locObj.country].filter(Boolean).join(', ');
      let desc = '';

      if (i < 50 && job.id) {
        try {
          const dResp = await safeFetch(
            `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(company)}/postings/${encodeURIComponent(String(job.id))}`,
            { timeoutMs: 6500 }
          );
          if (dResp.ok) {
            const dJson = (await dResp.json()) as {
              jobAd?: { sections?: Record<string, { text?: string }> };
            };
            const sections = dJson.jobAd?.sections || {};
            const htmlParts = Object.values(sections)
              .map((s) => s?.text || '')
              .filter(Boolean)
              .join(' ');
            desc = cleanHtmlText(htmlParts);
          }
        } catch {
          // Best-effort JD enrichment
        }
      }

      const srNonRemote =
        Boolean(locObj.hybrid) ||
        hasHybridOrOnsiteSignal(title, place, desc);
      const srPositiveRemote =
        Boolean(locObj.remote) ||
        hasPositiveRemoteSignal(title, place, desc);
      const isRemote = srPositiveRemote && !srNonRemote;
      const jidStr = String(job.id || '');
      if (!jidStr) continue;
      const url = `https://jobs.smartrecruiters.com/${company}/${jidStr}`;
      if (!isDirectJobUrl(url)) continue;
      const finalDesc = desc || `${title} at ${emp.name}. Location: ${place || 'Unspecified'}.`;
      const id = canonicalJobId(emp.name, title, finalDesc, `smartrecruiters:${jidStr}`);
      rows.push({
        id,
        title,
        company: emp.name,
        location: isRemote && !/\bremote\b/i.test(place) ? `Remote · ${place || 'Global'}` : place || 'Unspecified',
        is_remote_flag: isRemote,
        description: finalDesc.slice(0, 16000),
        excerpt: finalDesc.slice(0, 680),
        desc_chars: finalDesc.length,
        posted_at: postedIso,
        precision: 'hour',
        posted_source: 'smartrecruiters',
        posted_text: 'ATS live feed',
        first_seen: nowIso,
        last_seen: nowIso,
        in_latest_scan: true,
        platforms: ['smartrecruiters'],
        ats_only: true,
        new_to_source: true,
        sources: [{ platform: 'smartrecruiters', job_id: String(job.id || id), url, via: [`ats:${emp.id}`], posted_at: postedIso }],
        apply_url: url,
      });
    }
    return { rows, state: 'ok' };
  }

  private async fetchAshby(emp: EmployerRecord): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const board = emp.ats?.board;
    if (!board) return { rows: [], state: 'no_adapter' };
    const resp = await safeFetch(`https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(board)}`, {
      timeoutMs: 9000,
    });
    if (!resp.ok) return { rows: [], state: resp.status === 429 ? 'throttled' : `http_${resp.status}`, error: `HTTP ${resp.status}` };
    const data = (await resp.json()) as { jobs?: Array<Record<string, unknown>> };
    const rows: RawJobInput[] = [];
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    for (const job of data.jobs || []) {
      const title = decodeHtmlEntities(String(job.title || ''));
      const postedIso = typeof job.publishedAt === 'string' ? job.publishedAt : nowIso;
      const ashAge = ageHours(postedIso, nowMs);
      if (isTooOldToCollect(ashAge, title)) continue;
      const loc = String(job.location || '');
      const workplaceType = String(job.workplaceType || '');
      const desc = cleanHtmlText(String(job.descriptionPlain || job.descriptionHtml || ''));
      if (!isRelevantRemoteBoardJob(title, desc)) continue;
      const ashbyNonRemote =
        WORKPLACE_NON_REMOTE_RE.test(workplaceType) ||
        hasHybridOrOnsiteSignal(title, loc, desc);
      const ashbyPositiveRemote =
        /^remote$/i.test(workplaceType) ||
        (!workplaceType && Boolean(job.isRemote)) ||
        hasPositiveRemoteSignal(title, loc, desc);
      const isRemote = ashbyPositiveRemote && !ashbyNonRemote;
      const jobUrl = typeof job.jobUrl === 'string' && isDirectJobUrl(job.jobUrl) ? job.jobUrl : '';
      const applyUrl = typeof job.applyUrl === 'string' && isDirectJobUrl(job.applyUrl) ? job.applyUrl : '';
      const finalUrl = applyUrl || jobUrl;
      if (!finalUrl) continue;
      const id = canonicalJobId(emp.name, title, desc, `ashby:${String(job.id || '')}`);
      rows.push({
        id,
        title,
        company: emp.name,
        location: isRemote && !/\bremote\b/i.test(loc) ? `Remote · ${loc || 'Global'}` : loc || 'Unspecified',
        is_remote_flag: isRemote,
        description: desc.slice(0, 16000),
        excerpt: desc.slice(0, 680),
        desc_chars: desc.length,
        posted_at: postedIso,
        precision: 'hour',
        posted_source: 'ashby',
        posted_text: 'ATS live feed',
        first_seen: nowIso,
        last_seen: nowIso,
        in_latest_scan: true,
        platforms: ['ashby'],
        ats_only: true,
        new_to_source: true,
        sources: [{ platform: 'ashby', job_id: String(job.id || id), url: jobUrl || finalUrl, via: [`ats:${emp.id}`], posted_at: postedIso }],
        apply_url: finalUrl,
      });
    }
    return { rows, state: 'ok' };
  }

  private async fetchEightfold(
    emp: EmployerRecord,
    quickMode = false
  ): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const rawHost = emp.ats?.host;
    const domain = emp.ats?.domain;
    if (!rawHost || !domain) return { rows: [], state: 'no_adapter' };
    const host = rawHost.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    const apiMode = emp.ats?.api_mode ?? 'pcsx';
    const terms = quickMode
      ? ['credit risk']
      : ['credit risk', 'risk analytics', 'model validation', 'data analytics', 'data engineer', 'power bi'];

    const found: Array<{
      jid: string;
      title: string;
      loc: string;
      workplace: string;
      postedIso: string;
      url: string;
      desc: string;
    }> = [];
    const seen = new Set<string>();
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let okResponses = 0;
    let lastError: string | undefined;
    let rateLimited = false;

    for (const term of terms) {
      const url =
        apiMode === 'v2'
          ? `https://${host}/api/apply/v2/jobs?domain=${encodeURIComponent(domain)}&query=${encodeURIComponent(term)}&start=0&num=20`
          : `https://${host}/api/pcsx/search?domain=${encodeURIComponent(domain)}&query=${encodeURIComponent(term)}&start=0`;
      const resp = await safeFetch(url, { timeoutMs: 10_000 });
      if (!resp.ok) {
        lastError = `HTTP ${resp.status}`;
        if (resp.status === 429) {
          rateLimited = true;
          break;
        }
        continue;
      }
      okResponses += 1;
      const json = (await resp.json()) as {
        positions?: Array<Record<string, unknown>>;
        data?: { positions?: Array<Record<string, unknown>> };
      };
      const positions = apiMode === 'v2' ? json.positions || [] : json.data?.positions || [];
      for (const pos of positions) {
        const jid = String(pos.id || pos.atsJobId || pos.ats_job_id || '');
        if (!jid || seen.has(jid)) continue;
        seen.add(jid);
        const title = decodeHtmlEntities(String(pos.name || pos.posting_name || ''));
        if (!RELEVANT_TITLE_RE.test(title)) continue;
        const postedRaw = pos.postedTs ?? pos.t_update ?? pos.t_create ?? pos.creationTs;
        const postedIso = parseIsoSafe(postedRaw, nowIso);
        if (isTooOldToCollect(ageHours(postedIso, nowMs), title)) continue;
        const rawLocs = Array.isArray(pos.locations) ? pos.locations.map(String).filter(Boolean) : [];
        const loc = String(pos.location || rawLocs.join('; ') || 'Unspecified');
        const workplace = String(pos.workLocationOption || pos.work_location_option || '');
        const posPath = typeof pos.positionUrl === 'string'
          ? pos.positionUrl
          : typeof pos.canonicalPositionUrl === 'string'
            ? pos.canonicalPositionUrl
            : `/careers/job/${encodeURIComponent(jid)}`;
        const fullUrl = posPath.startsWith('http') ? posPath : `https://${host}${posPath.startsWith('/') ? '' : '/'}${posPath}`;
        if (!isDirectJobUrl(fullUrl)) continue;
        const desc = cleanHtmlText(String(pos.job_description || pos.jobDescription || ''));
        found.push({ jid, title, loc, workplace, postedIso, url: fullUrl, desc });
      }
      await sleep(220);
    }

    if (okResponses === 0) {
      if (rateLimited) return { rows: [], state: 'throttled', error: lastError };
      return { rows: [], state: lastError ? 'error' : 'unexpected_response', error: lastError };
    }

    found.sort(
      (a, b) =>
        detailPriority({ ...b, remoteType: b.workplace }) - detailPriority({ ...a, remoteType: a.workplace })
    );
    const detailLimit = quickMode ? 3 : 35;
    let detailsTried = 0;
    const rows: RawJobInput[] = [];

    for (const item of found) {
      let desc = item.desc;
      let workplace = item.workplace;
      if (desc.length < 150 && detailsTried < detailLimit && !WORKPLACE_NON_REMOTE_RE.test(workplace)) {
        detailsTried += 1;
        try {
          const dUrl =
            apiMode === 'v2'
              ? `https://${host}/api/apply/v2/jobs/${encodeURIComponent(item.jid)}?domain=${encodeURIComponent(domain)}`
              : `https://${host}/api/pcsx/position_details?position_id=${encodeURIComponent(item.jid)}&domain=${encodeURIComponent(domain)}&hl=en`;
          const dResp = await safeFetch(dUrl, { timeoutMs: 8500 });
          if (dResp.ok) {
            const dJson = (await dResp.json()) as {
              job_description?: string;
              work_location_option?: string;
              data?: { jobDescription?: string; workLocationOption?: string };
            };
            const dBody = apiMode === 'v2' ? dJson.job_description : dJson.data?.jobDescription;
            const dWp = apiMode === 'v2' ? dJson.work_location_option : dJson.data?.workLocationOption;
            if (dBody) desc = cleanHtmlText(dBody);
            if (dWp) workplace = String(dWp);
          }
        } catch {
          // Best-effort detail fetch
        }
        await sleep(220);
      }
      const nonRemote =
        WORKPLACE_NON_REMOTE_RE.test(workplace) || hasHybridOrOnsiteSignal(item.title, item.loc, desc);
      const positiveRemote =
        /\b(?:remote|virtual|work\s+from\s+home|telecommute)\b/i.test(workplace) ||
        hasPositiveRemoteSignal(item.title, item.loc, desc);
      const isRemote = positiveRemote && !nonRemote;
      const finalDesc = desc || `${item.title} at ${emp.name}. Location: ${item.loc}.`;
      const id = canonicalJobId(emp.name, item.title, finalDesc, `eightfold:${item.jid}`);
      rows.push({
        id,
        title: item.title,
        company: emp.name,
        location: isRemote && !/\bremote\b/i.test(item.loc) ? `Remote · ${item.loc}` : item.loc,
        is_remote_flag: isRemote,
        has_full_jd: desc.length >= 120,
        description: finalDesc.slice(0, 16000),
        excerpt: finalDesc.slice(0, 680),
        desc_chars: finalDesc.length,
        posted_at: item.postedIso,
        precision: 'day',
        posted_source: 'eightfold',
        posted_text: 'ATS live feed',
        first_seen: nowIso,
        last_seen: nowIso,
        in_latest_scan: true,
        platforms: ['eightfold'],
        ats_only: true,
        new_to_source: true,
        employer_workplace: officeByEmployer(workplace, item.loc),
        sources: [{ platform: 'eightfold', job_id: item.jid, url: item.url, via: [`ats:${emp.id}`], posted_at: item.postedIso }],
        apply_url: item.url,
      });
    }
    return { rows, state: rateLimited ? 'partial' : 'ok', error: rateLimited ? lastError : undefined };
  }

  private async fetchWorkableDirect(emp: EmployerRecord): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const slug = emp.ats?.slug || emp.ats?.company;
    if (!slug) return { rows: [], state: 'no_adapter' };
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const seen = new Set<string>();
    const pending: Array<Record<string, unknown>> = [];
    let token: string | undefined;
    let ok = 0;
    let lastError: string | undefined;

    for (let page = 1; page <= 5; page += 1) {
      const resp = await safeFetch(`https://apply.workable.com/api/v3/accounts/${encodeURIComponent(slug)}/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: '',
          location: [],
          department: [],
          worktype: [],
          remote: [],
          ...(token ? { token } : {}),
        }),
        timeoutMs: 10_000,
      });
      if (!resp.ok) {
        lastError = `HTTP ${resp.status}`;
        break;
      }
      ok += 1;
      const data = (await resp.json()) as {
        nextPage?: string | null;
        results?: Array<Record<string, unknown>>;
      };
      const results = data.results || [];
      if (results.length === 0) break;
      for (const job of results) {
        const sc = String(job.shortcode || job.id || '');
        if (!sc || seen.has(sc)) continue;
        seen.add(sc);
        const title = decodeHtmlEntities(String(job.title || ''));
        if (!RELEVANT_TITLE_RE.test(title)) continue;
        const postedIso = parseIsoSafe(job.published, nowIso);
        if (isTooOldToCollect(ageHours(postedIso, nowMs), title)) continue;
        pending.push(job);
      }
      if (!data.nextPage) break;
      token = data.nextPage;
      await sleep(200);
    }

    if (ok === 0) {
      return { rows: [], state: 'error', error: lastError };
    }

    pending.sort((a, b) => {
      const locA = (a.location as { city?: string; country?: string } | undefined) || {};
      const locB = (b.location as { city?: string; country?: string } | undefined) || {};
      return (
        detailPriority({
          title: String(b.title || ''),
          loc: [locB.city, locB.country].filter(Boolean).join(', '),
          remoteType: b.remote === true ? 'Remote' : String(b.workplace || ''),
        }) -
        detailPriority({
          title: String(a.title || ''),
          loc: [locA.city, locA.country].filter(Boolean).join(', '),
          remoteType: a.remote === true ? 'Remote' : String(a.workplace || ''),
        })
      );
    });

    const rows: RawJobInput[] = [];
    for (let i = 0; i < Math.min(pending.length, 40); i += 1) {
      const job = pending[i];
      const sc = String(job.shortcode || '');
      const title = decodeHtmlEntities(String(job.title || ''));
      const postedIso = parseIsoSafe(job.published, nowIso);
      const locObj = (job.location as { city?: string; country?: string } | undefined) || {};
      const loc = [locObj.city, locObj.country].filter(Boolean).join(', ') || 'Unspecified';
      let desc = '';
      let isRemoteFlag = job.remote === true || String(job.workplace || '').toLowerCase() === 'remote';
      if (sc) {
        try {
          const dResp = await safeFetch(
            `https://apply.workable.com/api/v2/accounts/${encodeURIComponent(slug)}/jobs/${encodeURIComponent(sc)}`,
            { timeoutMs: 8000 }
          );
          if (dResp.ok) {
            const dJson = (await dResp.json()) as {
              description?: string;
              requirements?: string;
              benefits?: string;
              remote?: boolean;
              workplace?: string;
            };
            desc = cleanHtmlText(
              [dJson.description, dJson.requirements, dJson.benefits].filter(Boolean).join(' ')
            );
            if (typeof dJson.remote === 'boolean') isRemoteFlag = dJson.remote;
          }
        } catch {
          // Best-effort detail
        }
        await sleep(160);
      }
      const nonRemote = hasHybridOrOnsiteSignal(title, loc, desc);
      const positiveRemote = isRemoteFlag || hasPositiveRemoteSignal(title, loc, desc);
      const isRemote = positiveRemote && !nonRemote;
      const url = `https://apply.workable.com/${encodeURIComponent(slug)}/j/${encodeURIComponent(sc)}/`;
      if (!isDirectJobUrl(url)) continue;
      const finalDesc = desc || `${title} at ${emp.name}. Location: ${loc}.`;
      const id = canonicalJobId(emp.name, title, finalDesc, `workable:${sc}`);
      rows.push({
        id,
        title,
        company: emp.name,
        location: isRemote && !/\bremote\b/i.test(loc) ? `Remote · ${loc}` : loc,
        is_remote_flag: isRemote,
        has_full_jd: desc.length >= 120,
        description: finalDesc.slice(0, 16000),
        excerpt: finalDesc.slice(0, 680),
        desc_chars: finalDesc.length,
        posted_at: postedIso,
        precision: 'day',
        posted_source: 'workable',
        posted_text: 'ATS live feed',
        first_seen: nowIso,
        last_seen: nowIso,
        in_latest_scan: true,
        platforms: ['workable'],
        ats_only: true,
        new_to_source: true,
        sources: [{ platform: 'workable', job_id: sc, url, via: [`ats:${emp.id}`], posted_at: postedIso }],
        apply_url: url,
      });
    }
    return { rows, state: 'ok' };
  }

  private async fetchBambooHR(emp: EmployerRecord): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const slug = emp.ats?.slug || emp.ats?.company;
    if (!slug) return { rows: [], state: 'no_adapter' };
    const resp = await safeFetch(`https://${encodeURIComponent(slug)}.bamboohr.com/careers/list`, {
      timeoutMs: 9000,
    });
    if (!resp.ok) {
      return { rows: [], state: resp.status === 429 ? 'throttled' : `http_${resp.status}`, error: `HTTP ${resp.status}` };
    }
    const data = (await resp.json()) as { result?: Array<Record<string, unknown>> };
    const nowIso = new Date().toISOString();
    const candidates = (data.result || []).filter((j) =>
      RELEVANT_TITLE_RE.test(String(j.jobOpeningName || ''))
    );
    const rows: RawJobInput[] = [];
    for (const job of candidates.slice(0, 30)) {
      const jid = String(job.id || '');
      if (!jid) continue;
      const title = decodeHtmlEntities(String(job.jobOpeningName || ''));
      const locObj = (job.location as { city?: string; state?: string } | undefined) || {};
      let loc = [locObj.city, locObj.state].filter(Boolean).join(', ') || 'Unspecified';
      let desc = '';
      let isRemoteFlag = job.isRemote === true;
      try {
        const dResp = await safeFetch(
          `https://${encodeURIComponent(slug)}.bamboohr.com/careers/${encodeURIComponent(jid)}/detail`,
          { timeoutMs: 7500 }
        );
        if (dResp.ok) {
          const dJson = (await dResp.json()) as { result?: { jobOpening?: Record<string, unknown> } };
          const opening = dJson.result?.jobOpening || {};
          if (opening.description) desc = cleanHtmlText(String(opening.description));
          if (typeof opening.isRemote === 'boolean') isRemoteFlag = opening.isRemote;
          if (opening.locationType === '1' || /remote/i.test(String(opening.locationType || ''))) isRemoteFlag = true;
          const oLoc = opening.location as { city?: string; state?: string } | undefined;
          if (oLoc?.city) loc = [oLoc.city, oLoc.state].filter(Boolean).join(', ');
        }
      } catch {
        // Best-effort detail
      }
      const nonRemote = hasHybridOrOnsiteSignal(title, loc, desc);
      const isRemote = (isRemoteFlag || hasPositiveRemoteSignal(title, loc, desc)) && !nonRemote;
      const url = `https://${slug}.bamboohr.com/careers/${encodeURIComponent(jid)}`;
      if (!isDirectJobUrl(url)) continue;
      const finalDesc = desc || `${title} at ${emp.name}. Location: ${loc}.`;
      const id = canonicalJobId(emp.name, title, finalDesc, `bamboohr:${jid}`);
      rows.push({
        id,
        title,
        company: emp.name,
        location: isRemote && !/\bremote\b/i.test(loc) ? `Remote · ${loc}` : loc,
        is_remote_flag: isRemote,
        has_full_jd: desc.length >= 120,
        description: finalDesc.slice(0, 16000),
        excerpt: finalDesc.slice(0, 680),
        desc_chars: finalDesc.length,
        posted_at: nowIso,
        precision: 'day',
        posted_source: 'bamboohr',
        posted_text: 'ATS live feed',
        first_seen: nowIso,
        last_seen: nowIso,
        in_latest_scan: true,
        platforms: ['bamboohr'],
        ats_only: true,
        new_to_source: true,
        sources: [{ platform: 'bamboohr', job_id: jid, url, via: [`ats:${emp.id}`], posted_at: nowIso }],
        apply_url: url,
      });
    }
    return { rows, state: 'ok' };
  }

  private async fetchRecruitee(emp: EmployerRecord): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const slug = emp.ats?.slug || emp.ats?.company;
    if (!slug) return { rows: [], state: 'no_adapter' };
    const resp = await safeFetch(`https://${encodeURIComponent(slug)}.recruitee.com/api/offers/`, {
      timeoutMs: 9000,
    });
    if (!resp.ok) {
      return { rows: [], state: resp.status === 429 ? 'throttled' : `http_${resp.status}`, error: `HTTP ${resp.status}` };
    }
    const data = (await resp.json()) as { offers?: Array<Record<string, unknown>> };
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const rows: RawJobInput[] = [];
    for (const offer of data.offers || []) {
      if (offer.status && String(offer.status).toLowerCase() !== 'published') continue;
      const title = decodeHtmlEntities(String(offer.title || ''));
      const desc = cleanHtmlText(`${String(offer.description || '')} ${String(offer.requirements || '')}`);
      if (!isRelevantRemoteBoardJob(title, desc)) continue;
      const postedIso = parseIsoSafe(offer.published_at || offer.created_at, nowIso);
      if (isTooOldToCollect(ageHours(postedIso, nowMs), title)) continue;
      const loc = String(offer.location || offer.city || 'Unspecified');
      const nonRemote = hasHybridOrOnsiteSignal(title, loc, desc);
      const isRemote = (offer.remote === true || hasPositiveRemoteSignal(title, loc, desc)) && !nonRemote;
      const url = typeof offer.careers_url === 'string' ? offer.careers_url : '';
      if (!isDirectJobUrl(url)) continue;
      const jid = String(offer.id || url);
      const id = canonicalJobId(emp.name, title, desc, `recruitee:${jid}`);
      rows.push({
        id,
        title,
        company: emp.name,
        location: isRemote && !/\bremote\b/i.test(loc) ? `Remote · ${loc}` : loc,
        is_remote_flag: isRemote,
        has_full_jd: desc.length >= 120,
        description: desc.slice(0, 16000),
        excerpt: desc.slice(0, 680),
        desc_chars: desc.length,
        posted_at: postedIso,
        precision: 'day',
        posted_source: 'recruitee',
        posted_text: 'ATS live feed',
        first_seen: nowIso,
        last_seen: nowIso,
        in_latest_scan: true,
        platforms: ['recruitee'],
        ats_only: true,
        new_to_source: true,
        sources: [{ platform: 'recruitee', job_id: jid, url, via: [`ats:${emp.id}`], posted_at: postedIso }],
        apply_url: url,
      });
    }
    return { rows, state: 'ok' };
  }

  private async fetchAtsForEmployer(
    emp: EmployerRecord,
    quickMode = false
  ): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    if (emp.ats?.type === 'workday') return this.fetchWorkday(emp, quickMode);
    if (emp.ats?.type === 'oracle') return this.fetchOracle(emp, quickMode);
    if (emp.ats?.type === 'greenhouse') return this.fetchGreenhouse(emp);
    if (emp.ats?.type === 'lever') return this.fetchLever(emp);
    if (emp.ats?.type === 'smartrecruiters') return this.fetchSmartRecruiters(emp);
    if (emp.ats?.type === 'ashby') return this.fetchAshby(emp);
    if (emp.ats?.type === 'eightfold') return this.fetchEightfold(emp, quickMode);
    if (emp.ats?.type === 'workable') return this.fetchWorkableDirect(emp);
    if (emp.ats?.type === 'bamboohr') return this.fetchBambooHR(emp);
    if (emp.ats?.type === 'recruitee') return this.fetchRecruitee(emp);
    return { rows: [], state: 'no_adapter' };
  }

  // =========================================================================
  // 18 ESTABLISHED NON-LINKEDIN REMOTE JOB PUBLISHING ADAPTERS (FRESH-FIRST)
  // =========================================================================

  private async fetchRemotive(source: RemoteBoardSourceDef): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const focusedQueries = ['credit', 'risk', 'sas', 'data engineer', 'analytics engineer', 'power bi'];
    const seen = new Set<string>();
    const rows: RawJobInput[] = [];
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let ok = 0;
    let lastError: string | undefined;

    const feedUrls = [
      { url: `${source.url}?limit=200`, tag: 'all:latest' },
      { url: `${source.url}?category=data`, tag: 'category:data' },
      { url: `${source.url}?category=software-dev`, tag: 'category:software-dev' },
      { url: `${source.url}?category=finance-legal`, tag: 'category:finance-legal' },
      ...focusedQueries.map((q) => ({ url: `${source.url}?search=${encodeURIComponent(q)}`, tag: q })),
    ];

    for (const feed of feedUrls) {
      try {
        const resp = await safeFetch(feed.url, { timeoutMs: 12_000 });
        if (!resp.ok) {
          lastError = `HTTP ${resp.status}`;
          continue;
        }
        ok += 1;
        const data = (await resp.json()) as { jobs?: Array<Record<string, unknown>> };
        for (const job of data.jobs || []) {
          const jid = String(job.id || '');
          if (jid && seen.has(jid)) continue;
          if (jid) seen.add(jid);
          const postedIso = parseIsoSafe(job.publication_date, nowIso);
          const age = ageHours(postedIso, nowMs);
          const title = String(job.title || '');
          if (isTooOldToCollect(age, title)) continue;
          const desc = cleanHtmlText(String(job.description || ''));
          if (!isRelevantRemoteBoardJob(title, desc)) continue;
          const company = String(job.company_name || 'Unknown');
          const loc = String(job.candidate_required_location || 'Global');
          const url = typeof job.url === 'string' ? job.url : '';
          if (!isDirectJobUrl(url)) continue;
          const hybridOrOnsite = hasHybridOrOnsiteSignal(title, loc, desc);
          const id = canonicalJobId(company, title, desc, `remotive:${jid}`);
          rows.push({
            id,
            title,
            company,
            location: hybridOrOnsite ? loc : /\bremote\b/i.test(loc) ? loc : `Remote · ${loc || 'Global'}`,
            is_remote_flag: !hybridOrOnsite,
            description: desc.slice(0, 16000),
            excerpt: desc.slice(0, 680),
            desc_chars: desc.length,
            posted_at: postedIso,
            precision: 'hour',
            posted_source: 'remotive',
            posted_text: 'Remotive API',
            first_seen: nowIso,
            last_seen: nowIso,
            in_latest_scan: true,
            platforms: ['remotive'],
            ats_only: false,
            new_to_source: true,
            sources: [{ platform: 'remotive', job_id: jid || id, url, via: ['board:remotive', feed.tag], posted_at: postedIso }],
            apply_url: url,
          });
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message.slice(0, 120) : 'Network error';
      }
      await sleep(350);
    }
    return ok > 0 ? { rows, state: 'ok' } : { rows: [], state: 'error', error: lastError };
  }

  private async fetchJobicy(source: RemoteBoardSourceDef): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const tags = source.queries?.length ? source.queries : ['analytics', 'data', 'finance', 'risk'];
    const seen = new Set<string>();
    const rows: RawJobInput[] = [];
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let ok = 0;
    let lastError: string | undefined;

    const feedUrls = [
      { url: `${source.url}?count=100&geo=india`, label: 'geo:india' },
      { url: `${source.url}?count=100&geo=apac`, label: 'geo:apac' },
      { url: `${source.url}?count=100&geo=anywhere`, label: 'geo:anywhere' },
      { url: `${source.url}?count=100&industry=engineering`, label: 'industry:engineering' },
      { url: `${source.url}?count=100&industry=finance`, label: 'industry:finance' },
      { url: `${source.url}?count=100&industry=data-science`, label: 'industry:data-science' },
      { url: `${source.url}?count=100&industry=business`, label: 'industry:business' },
      { url: `${source.url}?count=100&industry=dev`, label: 'industry:dev' },
      ...tags.map((tag) => ({ url: `${source.url}?count=100&tag=${encodeURIComponent(tag)}`, label: tag })),
    ];

    for (const feed of feedUrls) {
      try {
        const resp = await safeFetch(feed.url, { timeoutMs: 12_000 });
        if (!resp.ok) {
          lastError = `HTTP ${resp.status}`;
          continue;
        }
        ok += 1;
        const data = (await resp.json()) as { jobs?: Array<Record<string, unknown>> };
        for (const job of data.jobs || []) {
          const jid = String(job.id || '');
          if (jid && seen.has(jid)) continue;
          if (jid) seen.add(jid);
          const postedIso = parseIsoSafe(job.pubDate, nowIso);
          const age = ageHours(postedIso, nowMs);
          const title = decodeHtmlEntities(String(job.jobTitle || ''));
          if (isTooOldToCollect(age, title)) continue;
          const desc = cleanHtmlText(String(job.jobDescription || job.jobExcerpt || ''));
          if (!isRelevantRemoteBoardJob(title, desc)) continue;
          const company = decodeHtmlEntities(String(job.companyName || 'Unknown'));
          const loc = String(job.jobGeo || 'Global');
          const url = typeof job.url === 'string' ? job.url : '';
          if (!isDirectJobUrl(url)) continue;
          const hybridOrOnsite = hasHybridOrOnsiteSignal(title, loc, desc);
          const id = canonicalJobId(company, title, desc, `jobicy:${jid}`);
          rows.push({
            id,
            title,
            company,
            location: hybridOrOnsite ? loc : /\bremote\b/i.test(loc) ? loc : `Remote · ${loc || 'Global'}`,
            is_remote_flag: !hybridOrOnsite,
            description: desc.slice(0, 16000),
            excerpt: desc.slice(0, 680),
            desc_chars: desc.length,
            posted_at: postedIso,
            precision: 'hour',
            posted_source: 'jobicy',
            posted_text: 'Jobicy API',
            first_seen: nowIso,
            last_seen: nowIso,
            in_latest_scan: true,
            platforms: ['jobicy'],
            ats_only: false,
            new_to_source: true,
            sources: [{ platform: 'jobicy', job_id: jid || id, url, via: ['board:jobicy', feed.label], posted_at: postedIso }],
            apply_url: url,
          });
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message.slice(0, 120) : 'Network error';
      }
    }
    // Phase C: Jobicy Unified Cursor-Paginated API (captures beyond v2's 100-item cap)
    let cursor: string | null = null;
    for (let page = 1; page <= 8; page += 1) {
      try {
        const uniUrl = cursor
          ? `https://jobicy.com/api/jobs?count=100&cursor=${encodeURIComponent(cursor)}`
          : 'https://jobicy.com/api/jobs?count=100';
        const resp = await safeFetch(uniUrl, { timeoutMs: 12_000 });
        if (!resp.ok) {
          lastError = `HTTP ${resp.status}`;
          break;
        }
        ok += 1;
        const data = (await resp.json()) as {
          jobs?: Array<Record<string, unknown>>;
          hasMore?: boolean;
          nextCursor?: string | null;
        };
        const pageJobs = data.jobs || [];
        if (pageJobs.length === 0) break;
        let oldestHours: number | null = null;
        for (const job of pageJobs) {
          const jid = String(job.id || '');
          if (jid && seen.has(jid)) continue;
          if (jid) seen.add(jid);
          const postedIso = parseIsoSafe(job.pubDate, nowIso);
          const age = ageHours(postedIso, nowMs);
          if (age !== null && (oldestHours === null || age > oldestHours)) oldestHours = age;
          const title = decodeHtmlEntities(String(job.jobTitle || ''));
          if (isTooOldToCollect(age, title)) continue;
          const desc = cleanHtmlText(String(job.jobDescription || job.jobExcerpt || ''));
          if (!isRelevantRemoteBoardJob(title, desc)) continue;
          const company = decodeHtmlEntities(String(job.companyName || 'Unknown'));
          const loc = String(job.jobGeo || 'Global');
          const url = typeof job.url === 'string' ? job.url : '';
          if (!isDirectJobUrl(url)) continue;
          const hybridOrOnsite = hasHybridOrOnsiteSignal(title, loc, desc);
          const id = canonicalJobId(company, title, desc, `jobicy:${jid}`);
          rows.push({
            id,
            title,
            company,
            location: hybridOrOnsite ? loc : /\bremote\b/i.test(loc) ? loc : `Remote · ${loc || 'Global'}`,
            is_remote_flag: !hybridOrOnsite,
            description: desc.slice(0, 16000),
            excerpt: desc.slice(0, 680),
            desc_chars: desc.length,
            posted_at: postedIso,
            precision: 'hour',
            posted_source: 'jobicy',
            posted_text: 'Jobicy Unified API',
            first_seen: nowIso,
            last_seen: nowIso,
            in_latest_scan: true,
            platforms: ['jobicy'],
            ats_only: false,
            new_to_source: true,
            sources: [{ platform: 'jobicy', job_id: jid || id, url, via: ['board:jobicy', `unified:p${page}`], posted_at: postedIso }],
            apply_url: url,
          });
        }
        if (!data.hasMore || !data.nextCursor || (oldestHours !== null && oldestHours > CREDIT_MAX_AGE_HOURS)) {
          break;
        }
        cursor = data.nextCursor;
        await sleep(220);
      } catch (err) {
        lastError = err instanceof Error ? err.message.slice(0, 120) : 'Network error';
        break;
      }
    }

    return ok > 0 ? { rows, state: 'ok' } : { rows: [], state: 'error', error: lastError };
  }

  private async fetchHimalayas(source: RemoteBoardSourceDef): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const queries = source.queries?.length ? source.queries : ['credit risk', 'risk analytics', 'data engineer'];
    const seen = new Set<string>();
    const rows: RawJobInput[] = [];
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let ok = 0;
    let lastError: string | undefined;

    const pushHimalayasJobs = (pageJobs: Array<Record<string, unknown>>, viaTag: string): { oldestHours: number | null; newestHours: number | null } => {
      let oldestHours: number | null = null;
      let newestHours: number | null = null;
      for (const job of pageJobs) {
        const postedIso = parseIsoSafe(job.pubDate, nowIso);
        const age = ageHours(postedIso, nowMs);
        if (age !== null) {
          if (oldestHours === null || age > oldestHours) oldestHours = age;
          if (newestHours === null || age < newestHours) newestHours = age;
        }
        const guid = String(job.guid || job.applicationLink || '');
        if (guid && seen.has(guid)) continue;
        if (guid) seen.add(guid);
        const title = String(job.title || '');
        if (isTooOldToCollect(age, title)) continue;
        const desc = cleanHtmlText(String(job.description || job.excerpt || ''));
        if (!isRelevantRemoteBoardJob(title, desc)) continue;
        const company = String(job.companyName || 'Unknown');
        const locs = Array.isArray(job.locationRestrictions) ? job.locationRestrictions.map(String).filter(Boolean) : [];
        const loc = locs.length > 0 ? locs.join(', ') : 'Global';
        const url = typeof job.applicationLink === 'string' && isDirectJobUrl(job.applicationLink)
          ? job.applicationLink
          : typeof job.guid === 'string' && isDirectJobUrl(job.guid)
            ? job.guid
            : '';
        if (!url) continue;
        const hybridOrOnsite = hasHybridOrOnsiteSignal(title, loc, desc);
        const id = canonicalJobId(company, title, desc, `himalayas:${guid}`);
        rows.push({
          id,
          title,
          company,
          location: hybridOrOnsite ? loc : /\bremote\b/i.test(loc) ? loc : `Remote · ${loc || 'Global'}`,
          is_remote_flag: !hybridOrOnsite,
          description: desc.slice(0, 16000),
          excerpt: desc.slice(0, 680),
          desc_chars: desc.length,
          posted_at: postedIso,
          precision: 'hour',
          posted_source: 'himalayas',
          posted_text: 'Himalayas API',
          first_seen: nowIso,
          last_seen: nowIso,
          in_latest_scan: true,
          platforms: ['himalayas'],
          ats_only: false,
          new_to_source: true,
          sources: [{ platform: 'himalayas', job_id: guid || id, url, via: ['board:himalayas', viaTag], posted_at: postedIso }],
          apply_url: url,
        });
      }
      return { oldestHours, newestHours };
    };

    // Phase A: Chronological newest-first firehose (up to 1,000 freshest postings)
    for (let offset = 0; offset <= 980; offset += 20) {
      try {
        const resp = await safeFetchWithRetry(
          `https://himalayas.app/jobs/api?limit=20&offset=${offset}`,
          { timeoutMs: 12_000 },
          1
        );
        if (!resp.ok) {
          lastError = `HTTP ${resp.status}`;
          break;
        }
        ok += 1;
        const data = (await resp.json()) as { jobs?: Array<Record<string, unknown>> };
        const pageJobs = data.jobs || [];
        if (pageJobs.length === 0) break;
        const { newestHours } = pushHimalayasJobs(pageJobs, 'firehose:latest');
        if (newestHours !== null && newestHours > 72) break;
        if (pageJobs.length < 20) break;
        await sleep(180);
      } catch (err) {
        lastError = err instanceof Error ? err.message.slice(0, 120) : 'Network error';
        break;
      }
    }

    // Phase B & C: India-targeted and Worldwide-targeted recent-sorted searches
    const geoModes = [
      { param: 'country=IN', tag: 'IN' },
      { param: 'worldwide=true', tag: 'WW' },
    ];
    for (const geo of geoModes) {
      for (const q of queries) {
        const windowHours = queryWindowHours(q);
        const maxPages = windowHours > DATA_MAX_AGE_HOURS ? 4 : 2;
        for (let page = 1; page <= maxPages; page += 1) {
          try {
            const resp = await safeFetchWithRetry(
              `${source.url}?q=${encodeURIComponent(q)}&${geo.param}&sort=recent&page=${page}`,
              { timeoutMs: 12_000 },
              1
            );
            if (!resp.ok) {
              lastError = `HTTP ${resp.status}`;
              break;
            }
            ok += 1;
            const data = (await resp.json()) as {
              totalCount?: number;
              jobs?: Array<Record<string, unknown>>;
            };
            const pageJobs = data.jobs || [];
            if (pageJobs.length === 0) break;
            const { oldestHours } = pushHimalayasJobs(pageJobs, `${geo.tag}:${q}`);
            if (
              pageJobs.length < 20 ||
              (oldestHours !== null && oldestHours > windowHours) ||
              (typeof data.totalCount === 'number' && page * 20 >= data.totalCount)
            ) {
              break;
            }
            await sleep(200);
          } catch (err) {
            lastError = err instanceof Error ? err.message.slice(0, 120) : 'Network error';
            break;
          }
        }
      }
    }

    return ok > 0 ? { rows, state: 'ok' } : { rows: [], state: 'error', error: lastError };
  }

  private async fetchHimalayasUnfiltered(
    source: RemoteBoardSourceDef,
    geoParam: 'country=IN' | 'worldwide=true',
    maxPages: number,
    viaTag: string
  ): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const seen = new Set<string>();
    const rows: RawJobInput[] = [];
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let ok = 0;
    let lastError: string | undefined;

    for (let page = 1; page <= maxPages; page += 1) {
      try {
        const resp = await safeFetchWithRetry(
          `${source.url}?${geoParam}&sort=recent&page=${page}`,
          { timeoutMs: 12_000 },
          1
        );
        if (!resp.ok) {
          lastError = `HTTP ${resp.status}`;
          break;
        }
        ok += 1;
        const data = (await resp.json()) as {
          totalCount?: number;
          jobs?: Array<Record<string, unknown>>;
        };
        const pageJobs = data.jobs || [];
        if (pageJobs.length === 0) break;
        let oldestHours: number | null = null;
        for (const job of pageJobs) {
          const postedIso = parseIsoSafe(job.pubDate, nowIso);
          const age = ageHours(postedIso, nowMs);
          if (age !== null && (oldestHours === null || age > oldestHours)) oldestHours = age;
          const guid = String(job.guid || job.applicationLink || '');
          if (guid && seen.has(guid)) continue;
          if (guid) seen.add(guid);
          const title = decodeHtmlEntities(String(job.title || ''));
          if (isTooOldToCollect(age, title)) continue;
          const desc = cleanHtmlText(String(job.description || job.excerpt || ''));
          if (!isRelevantRemoteBoardJob(title, desc)) continue;
          const company = decodeHtmlEntities(String(job.companyName || 'Unknown'));
          const locs = Array.isArray(job.locationRestrictions) ? job.locationRestrictions.map(String).filter(Boolean) : [];
          const loc = locs.length > 0 ? locs.join(', ') : geoParam === 'country=IN' ? 'India' : 'Global';
          const url = typeof job.applicationLink === 'string' && isDirectJobUrl(job.applicationLink)
            ? job.applicationLink
            : typeof job.guid === 'string' && isDirectJobUrl(job.guid)
              ? job.guid
              : '';
          if (!url) continue;
          const hybridOrOnsite = hasHybridOrOnsiteSignal(title, loc, desc);
          const id = canonicalJobId(company, title, desc, `himalayas:${guid}`);
          rows.push({
            id,
            title,
            company,
            location: hybridOrOnsite ? loc : /\bremote\b/i.test(loc) ? loc : `Remote · ${loc || 'Global'}`,
            is_remote_flag: !hybridOrOnsite,
            description: desc.slice(0, 16000),
            excerpt: desc.slice(0, 680),
            desc_chars: desc.length,
            posted_at: postedIso,
            precision: 'hour',
            posted_source: 'himalayas',
            posted_text: 'Himalayas API',
            first_seen: nowIso,
            last_seen: nowIso,
            in_latest_scan: true,
            platforms: ['himalayas'],
            ats_only: false,
            new_to_source: true,
            sources: [{ platform: 'himalayas', job_id: guid || id, url, via: [`board:${source.id}`, viaTag], posted_at: postedIso }],
            apply_url: url,
          });
        }
        if (
          pageJobs.length < 20 ||
          (oldestHours !== null && oldestHours > CREDIT_MAX_AGE_HOURS) ||
          (typeof data.totalCount === 'number' && page * 20 >= data.totalCount)
        ) {
          break;
        }
        await sleep(180);
      } catch (err) {
        lastError = err instanceof Error ? err.message.slice(0, 120) : 'Network error';
        break;
      }
    }

    return ok > 0 ? { rows, state: 'ok' } : { rows: [], state: 'error', error: lastError };
  }

  private async fetchWorkingNomads(source: RemoteBoardSourceDef): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const resp = await safeFetch(source.url, { timeoutMs: 12_000 });
    if (!resp.ok) return { rows: [], state: resp.status === 429 ? 'throttled' : `http_${resp.status}`, error: `HTTP ${resp.status}` };
    const items = (await resp.json()) as Array<Record<string, unknown>>;
    const rows: RawJobInput[] = [];
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    for (const job of Array.isArray(items) ? items : []) {
      const postedIso = parseIsoSafe(job.pub_date, nowIso);
      const wnAge = ageHours(postedIso, nowMs);
      const title = decodeHtmlEntities(String(job.title || ''));
      if (isTooOldToCollect(wnAge, title)) continue;
      const desc = cleanHtmlText(String(job.description || ''));
      if (!isRelevantRemoteBoardJob(title, desc)) continue;
      const company = decodeHtmlEntities(String(job.company_name || 'Unknown'));
      const loc = String(job.location || 'Global');
      const url = typeof job.url === 'string' ? job.url : '';
      if (!isDirectJobUrl(url)) continue;
      const hybridOrOnsite = hasHybridOrOnsiteSignal(title, loc, desc);
      const id = canonicalJobId(company, title, desc, `workingnomads:${url}`);
      rows.push({
        id,
        title,
        company,
        location: hybridOrOnsite ? loc : /\bremote\b/i.test(loc) ? loc : `Remote · ${loc || 'Global'}`,
        is_remote_flag: !hybridOrOnsite,
        description: desc.slice(0, 16000),
        excerpt: desc.slice(0, 680),
        desc_chars: desc.length,
        posted_at: postedIso,
        precision: 'hour',
        posted_source: 'workingnomads',
        posted_text: 'Working Nomads API',
        first_seen: nowIso,
        last_seen: nowIso,
        in_latest_scan: true,
        platforms: ['workingnomads'],
        ats_only: false,
        new_to_source: true,
        sources: [{ platform: 'workingnomads', job_id: id, url, via: ['board:workingnomads'], posted_at: postedIso }],
        apply_url: url,
      });
    }
    return { rows, state: 'ok' };
  }

  private async fetchRemoteOk(source: RemoteBoardSourceDef): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const feedUrls = [
      { url: source.url, tag: 'all' },
      { url: `${source.url}?tag=data`, tag: 'tag:data' },
      { url: `${source.url}?tag=analytics`, tag: 'tag:analytics' },
      { url: `${source.url}?tag=python`, tag: 'tag:python' },
      { url: `${source.url}?tag=finance`, tag: 'tag:finance' },
      { url: `${source.url}?tag=bi`, tag: 'tag:bi' },
      { url: `${source.url}?tag=analyst`, tag: 'tag:analyst' },
      { url: `${source.url}?tag=sql`, tag: 'tag:sql' },
    ];
    const seenIds = new Set<string>();
    const rows: RawJobInput[] = [];
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let ok = 0;
    let lastError: string | undefined;

    for (const feed of feedUrls) {
      try {
        const resp = await safeFetch(feed.url, { timeoutMs: 12_000 });
        if (!resp.ok) {
          lastError = `HTTP ${resp.status}`;
          continue;
        }
        ok += 1;
        const items = (await resp.json()) as Array<Record<string, unknown>>;
        // Index 0 is the legal metadata notice
        for (const job of Array.isArray(items) ? items.slice(1) : []) {
          const rawId = String(job.id || job.url || '');
          if (rawId && seenIds.has(rawId)) continue;
          if (rawId) seenIds.add(rawId);
          const postedIso = parseIsoSafe(job.date ?? job.epoch, nowIso);
          const roAge = ageHours(postedIso, nowMs);
          const title = decodeHtmlEntities(String(job.position || job.title || ''));
          if (isTooOldToCollect(roAge, title)) continue;
          if (!title) continue;
          const tags = Array.isArray(job.tags) ? job.tags.map(String).join(' ') : '';
          const desc = cleanHtmlText(`${String(job.description || '')} ${tags}`);
          if (!isRelevantRemoteBoardJob(title, desc)) continue;
          const company = decodeHtmlEntities(String(job.company || 'Unknown'));
          const loc = String(job.location || 'Global');
          const url = typeof job.apply_url === 'string' && isDirectJobUrl(job.apply_url)
            ? job.apply_url
            : typeof job.url === 'string' && isDirectJobUrl(job.url)
              ? job.url
              : '';
          if (!url) continue;
          const hybridOrOnsite = hasHybridOrOnsiteSignal(title, loc, desc);
          const id = canonicalJobId(company, title, desc, `remoteok:${String(job.id || url)}`);
          rows.push({
            id,
            title,
            company,
            location: hybridOrOnsite ? loc : /\bremote\b/i.test(loc) ? loc : `Remote · ${loc || 'Global'}`,
            is_remote_flag: !hybridOrOnsite,
            description: desc.slice(0, 16000),
            excerpt: desc.slice(0, 680),
            desc_chars: desc.length,
            posted_at: postedIso,
            precision: 'hour',
            posted_source: 'remoteok',
            posted_text: 'RemoteOK API',
            first_seen: nowIso,
            last_seen: nowIso,
            in_latest_scan: true,
            platforms: ['remoteok'],
            ats_only: false,
            new_to_source: true,
            sources: [{ platform: 'remoteok', job_id: String(job.id || id), url, via: ['board:remoteok', feed.tag], posted_at: postedIso }],
            apply_url: url,
          });
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message.slice(0, 120) : 'Network error';
      }
      await sleep(350);
    }
    return ok > 0 ? { rows, state: 'ok' } : { rows: [], state: 'error', error: lastError };
  }

  private async fetchWeWorkRemotely(source: RemoteBoardSourceDef): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const feedUrls = [
      source.url,
      'https://weworkremotely.com/categories/remote-management-and-finance-jobs.rss',
      'https://weworkremotely.com/categories/remote-programming-jobs.rss',
      'https://weworkremotely.com/categories/remote-devops-sysadmin-jobs.rss',
      'https://weworkremotely.com/categories/remote-back-end-programming-jobs.rss',
      'https://weworkremotely.com/categories/remote-full-stack-programming-jobs.rss',
      'https://weworkremotely.com/categories/remote-product-jobs.rss',
    ];
    const seenLinks = new Set<string>();
    const rows: RawJobInput[] = [];
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let ok = 0;
    let lastError: string | undefined;

    for (const feedUrl of feedUrls) {
      try {
        const resp = await safeFetch(feedUrl, { timeoutMs: 14_000 });
        if (!resp.ok) {
          lastError = `HTTP ${resp.status}`;
          continue;
        }
        ok += 1;
        const xml = await resp.text();
        const $ = cheerio.load(xml, { xmlMode: true });

        $('item').each((_, el) => {
          const link = $(el).find('link').first().text().trim();
          if (!link || seenLinks.has(link) || !isDirectJobUrl(link)) return;
          seenLinks.add(link);
          const pubDate = $(el).find('pubDate').first().text().trim();
          const postedIso = parseIsoSafe(pubDate, nowIso);
          const wwrAge = ageHours(postedIso, nowMs);
          const rawTitle = decodeHtmlEntities($(el).find('title').first().text().trim());
          const colonIdx = rawTitle.indexOf(':');
          const company = colonIdx > 0 ? rawTitle.slice(0, colonIdx).trim() : 'Remote Employer';
          const title = colonIdx > 0 ? rawTitle.slice(colonIdx + 1).trim() : rawTitle;
          if (isTooOldToCollect(wwrAge, title)) return;
          if (!title) return;
          const desc = cleanHtmlText($(el).find('description').first().text());
          if (!isRelevantRemoteBoardJob(title, desc)) return;
          const region = $(el).find('region').first().text().trim() || 'Global';
          const hybridOrOnsite = hasHybridOrOnsiteSignal(title, region, desc);
          const id = canonicalJobId(company, title, desc, `weworkremotely:${link}`);
          rows.push({
            id,
            title,
            company,
            location: hybridOrOnsite ? region : /\bremote\b/i.test(region) ? region : `Remote · ${region || 'Global'}`,
            is_remote_flag: !hybridOrOnsite,
            description: desc.slice(0, 16000),
            excerpt: desc.slice(0, 680),
            desc_chars: desc.length,
            posted_at: postedIso,
            precision: 'hour',
            posted_source: 'weworkremotely',
            posted_text: 'We Work Remotely RSS',
            first_seen: nowIso,
            last_seen: nowIso,
            in_latest_scan: true,
            platforms: ['weworkremotely'],
            ats_only: false,
            new_to_source: true,
            sources: [{ platform: 'weworkremotely', job_id: id, url: link, via: ['board:weworkremotely'], posted_at: postedIso }],
            apply_url: link,
          });
        });
      } catch (err) {
        lastError = err instanceof Error ? err.message.slice(0, 120) : 'Network error';
      }
    }

    return ok > 0 ? { rows, state: 'ok' } : { rows: [], state: 'error', error: lastError };
  }

  private async fetchArbeitnow(source: RemoteBoardSourceDef): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const seen = new Set<string>();
    const rows: RawJobInput[] = [];
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let ok = 0;
    let lastError: string | undefined;

    for (let page = 1; page <= 20; page += 1) {
      try {
        const resp = await safeFetch(`${source.url}?page=${page}`, { timeoutMs: 12_000 });
        if (!resp.ok) {
          lastError = `HTTP ${resp.status}`;
          if (resp.status === 429 && ok === 0) return { rows: [], state: 'throttled', error: lastError };
          break;
        }
        ok += 1;
        const data = (await resp.json()) as { data?: Array<Record<string, unknown>> };
        const items = data.data || [];
        if (items.length === 0) break;
        let oldestHours: number | null = null;
        for (const job of items) {
          const slug = String(job.slug || '');
          if (slug && seen.has(slug)) continue;
          if (slug) seen.add(slug);
          const postedIso = parseIsoSafe(job.created_at, nowIso);
          const age = ageHours(postedIso, nowMs);
          if (age !== null && (oldestHours === null || age > oldestHours)) oldestHours = age;
          if (job.remote !== true) continue;
          const title = String(job.title || '');
          if (isTooOldToCollect(age, title)) continue;
          const desc = cleanHtmlText(String(job.description || ''));
          if (!isRelevantRemoteBoardJob(title, desc)) continue;
          const company = String(job.company_name || 'Unknown');
          const loc = String(job.location || 'Europe / Global');
          const url = typeof job.url === 'string' ? job.url : '';
          if (!isDirectJobUrl(url)) continue;
          const hybridOrOnsite = hasHybridOrOnsiteSignal(title, loc, desc);
          const id = canonicalJobId(company, title, desc, `arbeitnow:${slug || url}`);
          rows.push({
            id,
            title,
            company,
            location: hybridOrOnsite ? loc : /\bremote\b/i.test(loc) ? loc : `Remote · ${loc || 'Global'}`,
            is_remote_flag: !hybridOrOnsite,
            description: desc.slice(0, 16000),
            excerpt: desc.slice(0, 680),
            desc_chars: desc.length,
            posted_at: postedIso,
            precision: 'hour',
            posted_source: 'arbeitnow',
            posted_text: 'Arbeitnow API',
            first_seen: nowIso,
            last_seen: nowIso,
            in_latest_scan: true,
            platforms: ['arbeitnow'],
            ats_only: false,
            new_to_source: true,
            sources: [{ platform: 'arbeitnow', job_id: slug || id, url, via: ['board:arbeitnow'], posted_at: postedIso }],
            apply_url: url,
          });
        }
        if (oldestHours !== null && oldestHours > DATA_MAX_AGE_HOURS) break;
      } catch (err) {
        lastError = err instanceof Error ? err.message.slice(0, 120) : 'Network error';
        break;
      }
    }
    return ok > 0 ? { rows, state: 'ok' } : { rows: [], state: 'error', error: lastError };
  }

  private async fetchRealWorkFromAnywhere(source: RemoteBoardSourceDef): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const resp = await safeFetch(source.url, { timeoutMs: 14_000 });
    if (!resp.ok) return { rows: [], state: resp.status === 429 ? 'throttled' : `http_${resp.status}`, error: `HTTP ${resp.status}` };
    const xml = await resp.text();
    const $ = cheerio.load(xml, { xmlMode: true });
    const rows: RawJobInput[] = [];
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    $('item').each((_, el) => {
      const pubDate = $(el).find('pubDate').first().text().trim();
      const postedIso = parseIsoSafe(pubDate, nowIso);
      const rwAge = ageHours(postedIso, nowMs);
      const rawTitle = decodeHtmlEntities($(el).find('title').first().text().trim());
      const atMatch = rawTitle.match(/^(.+?)\s+at\s+(.+)$/i);
      const title = atMatch ? atMatch[1].trim() : rawTitle;
      if (isTooOldToCollect(rwAge, title)) return;
      const company = atMatch ? atMatch[2].trim() : 'Remote Employer';
      if (!title) return;
      const desc = cleanHtmlText($(el).find('description').first().text());
      if (!isRelevantRemoteBoardJob(title, desc)) return;
      const link = $(el).find('link').first().text().trim() || $(el).find('guid').first().text().trim();
      if (!isDirectJobUrl(link)) return;
      const hybridOrOnsite = hasHybridOrOnsiteSignal(title, 'Remote · Worldwide', desc);
      const id = canonicalJobId(company, title, desc, `rwfa:${link}`);
      rows.push({
        id,
        title,
        company,
        location: hybridOrOnsite ? 'Unspecified' : 'Remote · Worldwide',
        is_remote_flag: !hybridOrOnsite,
        description: desc.slice(0, 16000),
        excerpt: desc.slice(0, 680),
        desc_chars: desc.length,
        posted_at: postedIso,
        precision: 'hour',
        posted_source: 'realworkfromanywhere',
        posted_text: 'Real Work From Anywhere RSS',
        first_seen: nowIso,
        last_seen: nowIso,
        in_latest_scan: true,
        platforms: ['realworkfromanywhere'],
        ats_only: false,
        new_to_source: true,
        sources: [{ platform: 'realworkfromanywhere', job_id: id, url: link, via: ['board:realworkfromanywhere'], posted_at: postedIso }],
        apply_url: link,
      });
    });

    return { rows, state: 'ok' };
  }

  private async fetchJobspresso(source: RemoteBoardSourceDef): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const resp = await safeFetch(source.url, { timeoutMs: 14_000 });
    if (!resp.ok) return { rows: [], state: resp.status === 429 ? 'throttled' : `http_${resp.status}`, error: `HTTP ${resp.status}` };
    const xml = await resp.text();
    const $ = cheerio.load(xml, { xmlMode: true });
    const rows: RawJobInput[] = [];
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    $('item').each((_, el) => {
      const pubDate = $(el).find('pubDate').first().text().trim();
      const postedIso = parseIsoSafe(pubDate, nowIso);
      const jpAge = ageHours(postedIso, nowMs);
      const title = decodeHtmlEntities($(el).find('title').first().text().trim());
      if (isTooOldToCollect(jpAge, title)) return;
      if (!title) return;
      const desc = cleanHtmlText($(el).find('description').first().text());
      if (!isRelevantRemoteBoardJob(title, desc)) return;
      const rawCreator = $(el).find('dc\\:creator, creator').first().text().trim();
      const parts = rawCreator.split(/<br\s*\/?>/i).map((p) => cleanHtmlText(p)).filter(Boolean);
      const company = parts[0] || 'Remote Employer';
      const rawLoc = (parts[1] || 'Worldwide').replace(/^[\s⚲📍·-]+/, '').trim() || 'Worldwide';
      const link = $(el).find('link').first().text().trim();
      if (!isDirectJobUrl(link)) return;
      const hybridOrOnsite = hasHybridOrOnsiteSignal(title, rawLoc, desc);
      const id = canonicalJobId(company, title, desc, `jobspresso:${link}`);
      rows.push({
        id,
        title,
        company,
        location: hybridOrOnsite ? rawLoc : /\bremote\b/i.test(rawLoc) ? rawLoc : `Remote · ${rawLoc}`,
        is_remote_flag: !hybridOrOnsite,
        description: desc.slice(0, 16000),
        excerpt: desc.slice(0, 680),
        desc_chars: desc.length,
        posted_at: postedIso,
        precision: 'hour',
        posted_source: 'jobspresso',
        posted_text: 'Jobspresso RSS',
        first_seen: nowIso,
        last_seen: nowIso,
        in_latest_scan: true,
        platforms: ['jobspresso'],
        ats_only: false,
        new_to_source: true,
        sources: [{ platform: 'jobspresso', job_id: id, url: link, via: ['board:jobspresso'], posted_at: postedIso }],
        apply_url: link,
      });
    });

    return { rows, state: 'ok' };
  }

  private async fetchNoDesk(source: RemoteBoardSourceDef): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const resp = await safeFetch(source.url, { timeoutMs: 14_000 });
    if (!resp.ok) return { rows: [], state: resp.status === 429 ? 'throttled' : `http_${resp.status}`, error: `HTTP ${resp.status}` };
    const xml = await resp.text();
    const $ = cheerio.load(xml, { xmlMode: true });
    const rows: RawJobInput[] = [];
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    $('item').each((_, el) => {
      const pubDate = $(el).find('pubDate').first().text().trim();
      const postedIso = parseIsoSafe(pubDate, nowIso);
      const ndAge = ageHours(postedIso, nowMs);
      const rawTitle = decodeHtmlEntities($(el).find('title').first().text().trim());
      const atMatch = rawTitle.match(/^(.+?)\s+at\s+(.+)$/i);
      const title = atMatch ? atMatch[1].trim() : rawTitle;
      if (isTooOldToCollect(ndAge, title)) return;
      const company = atMatch ? atMatch[2].trim() : 'Remote Employer';
      if (!title) return;
      const desc = cleanHtmlText($(el).find('description').first().text());
      if (!isRelevantRemoteBoardJob(title, desc)) return;
      const link = $(el).find('link').first().text().trim() || $(el).find('guid').first().text().trim();
      if (!isDirectJobUrl(link)) return;
      const hybridOrOnsite = hasHybridOrOnsiteSignal(title, 'Remote · Worldwide', desc);
      const id = canonicalJobId(company, title, desc, `nodesk:${link}`);
      rows.push({
        id,
        title,
        company,
        location: hybridOrOnsite ? 'Unspecified' : 'Remote · Worldwide',
        is_remote_flag: !hybridOrOnsite,
        has_full_jd: desc.length >= 450,
        description: desc.slice(0, 16000),
        excerpt: desc.slice(0, 680),
        desc_chars: desc.length,
        posted_at: postedIso,
        precision: 'hour',
        posted_source: 'nodesk',
        posted_text: 'NoDesk RSS',
        first_seen: nowIso,
        last_seen: nowIso,
        in_latest_scan: true,
        platforms: ['nodesk'],
        ats_only: false,
        new_to_source: true,
        sources: [{ platform: 'nodesk', job_id: id, url: link, via: ['board:nodesk'], posted_at: postedIso }],
        apply_url: link,
      });
    });

    return { rows, state: 'ok' };
  }

  private async fetchGetOnBoard(source: RemoteBoardSourceDef): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const queries = source.queries?.length ? source.queries : ['data engineer', 'data analytics', 'power bi', 'analytics', 'risk'];
    const seen = new Set<string>();
    const rows: RawJobInput[] = [];
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let ok = 0;
    let lastError: string | undefined;

    for (const q of queries) {
      try {
        const resp = await safeFetch(
          `${source.url}?query=${encodeURIComponent(q)}&per_page=50&page=1&expand=%5B%22company%22%5D`,
          { timeoutMs: 12_000 }
        );
        if (!resp.ok) {
          lastError = `HTTP ${resp.status}`;
          continue;
        }
        ok += 1;
        const json = (await resp.json()) as { data?: Array<Record<string, unknown>> };
        for (const job of json.data || []) {
          const jid = String(job.id || '');
          if (jid && seen.has(jid)) continue;
          if (jid) seen.add(jid);
          const attrs = (job.attributes as Record<string, unknown> | undefined) || {};
          if (attrs.remote !== true || attrs.remote_modality === 'remote_local') continue;
          if (String(attrs.lang || '').toLowerCase() === 'es') continue;
          const postedIso = parseIsoSafe(attrs.published_at, nowIso);
          const age = ageHours(postedIso, nowMs);
          const title = String(attrs.title || '');
          if (isTooOldToCollect(age, title)) continue;
          if (!title) continue;
          const desc = cleanHtmlText(
            [attrs.description, attrs.projects, attrs.functions, attrs.benefits, attrs.desirable]
              .map((p) => String(p || ''))
              .join(' ')
          );
          if (!isRelevantRemoteBoardJob(title, desc)) continue;
          const links = (job.links as { public_url?: string } | undefined) || {};
          const url = typeof links.public_url === 'string' ? links.public_url : '';
          if (!isDirectJobUrl(url)) continue;
          const compData = (attrs.company as { data?: { attributes?: { name?: string } } } | undefined)?.data;
          const company = String(compData?.attributes?.name || 'Remote Employer');
          const countries = Array.isArray(attrs.countries) ? attrs.countries.map(String).filter(Boolean) : [];
          const remoteZone = String(attrs.remote_zone || '').trim();
          const nonRemoteCountries = countries.filter((c) => c.toLowerCase() !== 'remote');
          const locParts = [...nonRemoteCountries, ...(remoteZone ? [remoteZone] : [])];
          const loc = locParts.length > 0 ? `Remote · ${locParts.join(', ')}` : 'Remote · Worldwide';
          const hybridOrOnsite = hasHybridOrOnsiteSignal(title, loc, desc);
          const id = canonicalJobId(company, title, desc, `getonboard:${jid}`);
          rows.push({
            id,
            title,
            company,
            location: hybridOrOnsite ? locParts.join(', ') || 'Unspecified' : loc,
            is_remote_flag: !hybridOrOnsite,
            description: desc.slice(0, 16000),
            excerpt: desc.slice(0, 680),
            desc_chars: desc.length,
            posted_at: postedIso,
            precision: 'hour',
            posted_source: 'getonboard',
            posted_text: 'GetOnBoard API',
            first_seen: nowIso,
            last_seen: nowIso,
            in_latest_scan: true,
            platforms: ['getonboard'],
            ats_only: false,
            new_to_source: true,
            sources: [{ platform: 'getonboard', job_id: jid || id, url, via: ['board:getonboard', q], posted_at: postedIso }],
            apply_url: url,
          });
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message.slice(0, 120) : 'Network error';
      }
      await sleep(350);
    }
    return ok > 0 ? { rows, state: 'ok' } : { rows: [], state: 'error', error: lastError };
  }

  private async fetchPythonOrg(source: RemoteBoardSourceDef): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const resp = await safeFetch(source.url, { timeoutMs: 14_000 });
    if (!resp.ok) return { rows: [], state: resp.status === 429 ? 'throttled' : `http_${resp.status}`, error: `HTTP ${resp.status}` };
    const xml = await resp.text();
    const $ = cheerio.load(xml, { xmlMode: true });
    const rows: RawJobInput[] = [];
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    $('item').each((_, el) => {
      const rawTitle = $(el).find('title').first().text().trim();
      const commaIdx = rawTitle.lastIndexOf(',');
      const title = commaIdx > 0 ? rawTitle.slice(0, commaIdx).trim() : rawTitle;
      const company = commaIdx > 0 ? rawTitle.slice(commaIdx + 1).trim() || 'Remote Employer' : 'Remote Employer';
      if (!title) return;
      const rawDesc = $(el).find('description').first().text();
      const firstLine = (rawDesc.split(/[\r\n<]/)[0] || '').trim();
      const rawLoc = firstLine.length <= 120 ? firstLine : '';
      const desc = cleanHtmlText(rawDesc);
      if (!isRelevantRemoteBoardJob(title, desc)) return;
      const isRemote =
        hasPositiveRemoteSignal(title, rawLoc, desc) &&
        !hasHybridOrOnsiteSignal(title, rawLoc, desc);
      if (!isRemote) return;
      const link = $(el).find('link').first().text().trim();
      if (!isDirectJobUrl(link)) return;
      const pubDate = $(el).find('pubDate').first().text().trim() || $(el).find('dc\\:date, date').first().text().trim();
      const postedIso = parseIsoSafe(pubDate, nowIso);
      const age = ageHours(postedIso, nowMs);
      if (isTooOldToCollect(age, title)) return;
      const id = canonicalJobId(company, title, desc, `pythonorg:${link}`);
      rows.push({
        id,
        title,
        company,
        location: rawLoc || 'Unspecified',
        is_remote_flag: true,
        has_full_jd: desc.length >= 450,
        description: desc.slice(0, 16000),
        excerpt: desc.slice(0, 680),
        desc_chars: desc.length,
        posted_at: postedIso,
        precision: 'hour',
        posted_source: 'pythonorg',
        posted_text: 'Python.org RSS',
        first_seen: nowIso,
        last_seen: nowIso,
        in_latest_scan: true,
        platforms: ['pythonorg'],
        ats_only: false,
        new_to_source: true,
        sources: [{ platform: 'pythonorg', job_id: id, url: link, via: ['board:pythonorg'], posted_at: postedIso }],
        apply_url: link,
      });
    });

    return { rows, state: 'ok' };
  }

  private async fetchLandingJobs(source: RemoteBoardSourceDef): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const resp = await safeFetch(source.url, { timeoutMs: 14_000 });
    if (!resp.ok) return { rows: [], state: resp.status === 429 ? 'throttled' : `http_${resp.status}`, error: `HTTP ${resp.status}` };
    const items = (await resp.json()) as Array<Record<string, unknown>>;
    const rows: RawJobInput[] = [];
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const ccMap: Record<string, string> = {
      IN: 'India',
      US: 'United States',
      GB: 'United Kingdom',
      UK: 'United Kingdom',
      BR: 'Brazil',
      PT: 'Portugal',
      DE: 'Germany',
      ES: 'Spain',
      FR: 'France',
      NL: 'Netherlands',
      PL: 'Poland',
      CA: 'Canada',
      AU: 'Australia',
      IE: 'Ireland',
      IT: 'Italy',
      SE: 'Sweden',
      CH: 'Switzerland',
      AT: 'Austria',
      BE: 'Belgium',
    };

    for (const job of Array.isArray(items) ? items : []) {
      if (job.remote !== true) continue;
      const postedIso = parseIsoSafe(job.published_at || job.updated_at, nowIso);
      const age = ageHours(postedIso, nowMs);
      const title = String(job.title || '');
      if (isTooOldToCollect(age, title)) continue;
      if (!title) continue;
      const tags = Array.isArray(job.tags) ? job.tags.map(String).join(' ') : '';
      const desc = cleanHtmlText(
        `${String(job.role_description || '')} ${String(job.main_requirements || '')} ${String(job.nice_to_have || '')} ${tags}`
      );
      if (!isRelevantRemoteBoardJob(title, desc)) continue;
      const url = typeof job.url === 'string' ? job.url : '';
      if (!isDirectJobUrl(url)) continue;
      const slugMatch = url.match(/\/at\/([^/]+)\//i);
      const company = slugMatch
        ? slugMatch[1].replace(/-/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase())
        : 'Remote Employer';
      const rawLocs = Array.isArray(job.locations)
        ? (job.locations as Array<{ country_code?: string }>)
            .map((l) => String(l?.country_code || '').toUpperCase())
            .filter(Boolean)
        : [];
      let loc = 'Remote · Worldwide';
      if (rawLocs.includes('IN')) {
        loc = 'Remote · India';
      } else if (rawLocs.length > 0) {
        loc = `Remote · ${rawLocs.map((c) => ccMap[c] || c).join(', ')}`;
      }
      const hybridOrOnsite = hasHybridOrOnsiteSignal(title, loc, desc);
      const id = canonicalJobId(company, title, desc, `landingjobs:${String(job.id || url)}`);
      rows.push({
        id,
        title,
        company,
        location: hybridOrOnsite ? loc.replace(/^Remote · /, '') : loc,
        is_remote_flag: !hybridOrOnsite,
        description: desc.slice(0, 16000),
        excerpt: desc.slice(0, 680),
        desc_chars: desc.length,
        posted_at: postedIso,
        precision: 'hour',
        posted_source: 'landingjobs',
        posted_text: 'Landing.jobs API',
        first_seen: nowIso,
        last_seen: nowIso,
        in_latest_scan: true,
        platforms: ['landingjobs'],
        ats_only: false,
        new_to_source: true,
        sources: [{ platform: 'landingjobs', job_id: String(job.id || id), url, via: ['board:landingjobs'], posted_at: postedIso }],
        apply_url: url,
      });
    }
    return { rows, state: 'ok' };
  }

  private async fetchHasJob(source: RemoteBoardSourceDef): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const resp = await safeFetch(source.url, { timeoutMs: 14_000 });
    if (!resp.ok) return { rows: [], state: resp.status === 429 ? 'throttled' : `http_${resp.status}`, error: `HTTP ${resp.status}` };
    const xml = await resp.text();
    const $ = cheerio.load(xml, { xmlMode: true });
    const rows: RawJobInput[] = [];
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    $('entry').each((_, el) => {
      const title = $(el).find('title').first().text().trim();
      if (!title) return;
      const link = $(el).find('link').first().attr('href') || $(el).find('id').first().text().trim();
      if (!isDirectJobUrl(link)) return;
      const rawLoc = $(el).find('location').first().text().trim();
      const pub = $(el).find('published').first().text().trim() || $(el).find('updated').first().text().trim();
      const postedIso = parseIsoSafe(pub, nowIso);
      const age = ageHours(postedIso, nowMs);
      if (isTooOldToCollect(age, title)) return;
      const contentHtml = $(el).find('content').first().text();
      const $content = cheerio.load(contentHtml || '');
      const company = $content('strong a, strong').first().text().trim() || 'India Tech Employer';
      const desc = $content.text().replace(/\s+/g, ' ').trim();
      if (!isRelevantRemoteBoardJob(title, desc)) return;
      const isRemote =
        hasPositiveRemoteSignal(title, rawLoc, desc) &&
        !hasHybridOrOnsiteSignal(title, rawLoc, desc);
      if (!isRemote) return;
      const finalLoc = /\bindia\b/i.test(rawLoc)
        ? rawLoc
        : rawLoc
          ? `Remote · ${rawLoc}, India`
          : 'Remote · India';
      const id = canonicalJobId(company, title, desc, `hasjob:${link}`);
      rows.push({
        id,
        title,
        company,
        location: finalLoc,
        is_remote_flag: true,
        has_full_jd: desc.length >= 450,
        description: desc.slice(0, 16000),
        excerpt: desc.slice(0, 680),
        desc_chars: desc.length,
        posted_at: postedIso,
        precision: 'hour',
        posted_source: 'hasjob',
        posted_text: 'HasJob Atom',
        first_seen: nowIso,
        last_seen: nowIso,
        in_latest_scan: true,
        platforms: ['hasjob'],
        ats_only: false,
        new_to_source: true,
        sources: [{ platform: 'hasjob', job_id: id, url: link, via: ['board:hasjob'], posted_at: postedIso }],
        apply_url: link,
      });
    });

    return { rows, state: 'ok' };
  }

  private async fetchRemoteFirstJobs(source: RemoteBoardSourceDef): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const resp = await safeFetch(source.url, { timeoutMs: 14_000 });
    if (!resp.ok) return { rows: [], state: resp.status === 429 ? 'throttled' : `http_${resp.status}`, error: `HTTP ${resp.status}` };
    const xml = await resp.text();
    const $ = cheerio.load(xml, { xmlMode: true });
    const rows: RawJobInput[] = [];
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    $('item').each((_, el) => {
      const pubDate = $(el).find('pubDate').first().text().trim();
      const postedIso = parseIsoSafe(pubDate, nowIso);
      const rfjAge = ageHours(postedIso, nowMs);
      const rawTitle = decodeHtmlEntities($(el).find('title').first().text().trim());
      const atMatch = rawTitle.match(/^(.+?)\s+at\s+(.+)$/i);
      const title = atMatch ? atMatch[1].trim() : rawTitle;
      if (isTooOldToCollect(rfjAge, title)) return;
      const company = atMatch ? atMatch[2].trim().replace(/\.$/, '') : 'Remote Employer';
      if (!title) return;
      const desc = cleanHtmlText($(el).find('description').first().text());
      if (!isRelevantRemoteBoardJob(title, desc)) return;
      const link = $(el).find('link').first().text().trim() || $(el).find('guid').first().text().trim();
      if (!isDirectJobUrl(link)) return;
      const hybridOrOnsite = hasHybridOrOnsiteSignal(title, 'Remote', desc);
      const id = canonicalJobId(company, title, desc, `remotefirstjobs:${link}`);
      rows.push({
        id,
        title,
        company,
        location: hybridOrOnsite ? 'Unspecified' : 'Remote · Worldwide',
        is_remote_flag: !hybridOrOnsite,
        has_full_jd: desc.length >= 450,
        description: desc.slice(0, 16000),
        excerpt: desc.slice(0, 680),
        desc_chars: desc.length,
        posted_at: postedIso,
        precision: 'hour',
        posted_source: 'remotefirstjobs',
        posted_text: 'RemoteFirstJobs RSS',
        first_seen: nowIso,
        last_seen: nowIso,
        in_latest_scan: true,
        platforms: ['remotefirstjobs'],
        ats_only: false,
        new_to_source: true,
        sources: [{ platform: 'remotefirstjobs', job_id: id, url: link, via: ['board:remotefirstjobs'], posted_at: postedIso }],
        apply_url: link,
      });
    });

    return { rows, state: 'ok' };
  }

  private async fetchFourDayWeek(source: RemoteBoardSourceDef): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const feedUrls = [
      { url: source.url, tag: 'all' },
      { url: `${source.url}&category=data`, tag: 'cat:data' },
      { url: `${source.url}&category=engineering`, tag: 'cat:engineering' },
      { url: `${source.url}&category=finance`, tag: 'cat:finance' },
      { url: `${source.url}&category=business`, tag: 'cat:business' },
    ];
    const seen = new Set<string>();
    const candidates: Array<{
      jid: string;
      slug: string;
      url: string;
      title: string;
      company: string;
      loc: string;
      level: string;
      cat: string;
      tag: string;
      postedIso: string;
    }> = [];
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let ok = 0;
    let lastError: string | undefined;

    for (const feed of feedUrls) {
      try {
        const resp = await safeFetch(feed.url, { timeoutMs: 12_000 });
        if (!resp.ok) {
          lastError = `HTTP ${resp.status}`;
          continue;
        }
        ok += 1;
        const data = (await resp.json()) as { jobs?: Array<Record<string, unknown>> };
        for (const job of data.jobs || []) {
          if (job.is_expired === true) continue;
          const workArr = String(job.work_arrangement || '').toLowerCase();
          if (workArr !== 'remote') continue;
          const jid = String(job.id || job.slug || '');
          if (jid && seen.has(jid)) continue;
          if (jid) seen.add(jid);
          const postedIso = parseIsoSafe(job.posted ?? job.inserted, nowIso);
          const fdwAge = ageHours(postedIso, nowMs);
          const title = decodeHtmlEntities(String(job.title || ''));
          if (isTooOldToCollect(fdwAge, title)) continue;
          if (!title) continue;
          const slug = String(job.slug || '');
          if (!slug) continue;
          const url = `https://4dayweek.io/remote-job/${encodeURIComponent(slug)}`;
          if (!isDirectJobUrl(url)) continue;
          const compObj = (job.company as { name?: string; hires_worldwide?: boolean } | undefined) || {};
          const company = decodeHtmlEntities(String(job.company_name || compObj.name || 'Remote Employer'));
          const locArr = Array.isArray(job.locations)
            ? (job.locations as Array<{ city?: string; country?: string; work_arrangement?: string }>)
            : [];
          if (locArr.some((l) => /hybrid|on[- ]?site|office/i.test(String(l?.work_arrangement || '')))) continue;
          const countries = Array.from(new Set(locArr.map((l) => String(l?.country || '').trim()).filter(Boolean)));
          const loc = compObj.hires_worldwide
            ? 'Remote · Worldwide'
            : countries.length > 0
              ? `Remote · ${countries.join(', ')}`
              : 'Remote · Worldwide';
          const level = String(job.level || '');
          const cat = String(job.category || '');
          if (!RELEVANT_TITLE_RE.test(title) && !/data|finance|business|engineering/i.test(cat)) continue;
          candidates.push({ jid, slug, url, title, company, loc, level, cat, tag: feed.tag, postedIso });
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message.slice(0, 120) : 'Network error';
      }
    }

    const targets = candidates.slice(0, 35);
    const enriched = await runWithConcurrency(targets, 3, async (c): Promise<RawJobInput | null> => {
      let fullDesc = `${c.title} at ${c.company}. Remote ${c.cat} (${c.level}) role. Location: ${c.loc}.`.trim();
      let loc = c.loc;
      try {
        const dResp = await safeFetch(`https://4dayweek.io/api/jobs/${encodeURIComponent(c.slug)}`, { timeoutMs: 10_000 });
        if (dResp.ok) {
          const dJson = (await dResp.json()) as { job?: Record<string, unknown> };
          const dJob = dJson.job || {};
          const rawBody = String(dJob.description || dJob.description_html || '');
          const extras = ['stack', 'skills', 'tools']
            .map((k) => (Array.isArray(dJob[k]) ? (dJob[k] as unknown[]).map(String).join(' ') : String(dJob[k] || '')))
            .filter(Boolean)
            .join(' ');
          const cleaned = cleanHtmlText(`${rawBody} ${extras}`);
          if (cleaned.length > 40) fullDesc = cleaned;
          const locRaw = String(dJob.location_raw || '').trim();
          if (locRaw && c.loc === 'Remote · Worldwide' && !/worldwide|anywhere|global/i.test(locRaw)) {
            loc = /\bremote\b/i.test(locRaw) ? locRaw : `Remote · ${locRaw}`;
          }
        }
      } catch {
        // Keep stub description on transient detail error
      }
      if (hasHybridOrOnsiteSignal(c.title, loc, fullDesc)) return null;
      if (!isRelevantRemoteBoardJob(c.title, `${c.cat} ${fullDesc}`)) return null;
      const id = canonicalJobId(c.company, c.title, fullDesc, `fourdayweek:${c.jid}`);
      return {
        id,
        title: c.title,
        company: c.company,
        location: loc,
        is_remote_flag: true,
        description: fullDesc.slice(0, 16000),
        excerpt: fullDesc.slice(0, 680),
        desc_chars: fullDesc.length,
        posted_at: c.postedIso,
        precision: 'hour',
        posted_source: 'fourdayweek',
        posted_text: '4dayweek Remote API',
        first_seen: nowIso,
        last_seen: nowIso,
        in_latest_scan: true,
        platforms: ['fourdayweek'],
        ats_only: false,
        new_to_source: true,
        sources: [{ platform: 'fourdayweek', job_id: c.jid || id, url: c.url, via: ['board:fourdayweek', c.tag], posted_at: c.postedIso }],
        apply_url: c.url,
      };
    });

    const rows = enriched.filter((r): r is RawJobInput => r !== null);
    return ok > 0 ? { rows, state: 'ok' } : { rows: [], state: 'error', error: lastError };
  }

  private async fetchWorkable(
    source: RemoteBoardSourceDef,
    indiaOnly: boolean
  ): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const seen = new Set<string>();
    const rows: RawJobInput[] = [];
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let ok = 0;
    let lastError: string | undefined;

    const feeds: Array<{ params: string; maxPages: number; tag: string }> = indiaOnly
      ? [
          { params: 'location=India&workplace=remote&day_range=7', maxPages: 10, tag: 'IN:location' },
          { params: 'query=India&workplace=remote&day_range=7', maxPages: 10, tag: 'IN:query' },
          { params: 'location=Bengaluru&workplace=remote&day_range=7', maxPages: 3, tag: 'IN:BLR' },
          { params: 'location=Mumbai&workplace=remote&day_range=7', maxPages: 3, tag: 'IN:MUM' },
          { params: 'location=Hyderabad&workplace=remote&day_range=7', maxPages: 3, tag: 'IN:HYD' },
          { params: 'location=Pune&workplace=remote&day_range=7', maxPages: 3, tag: 'IN:PNQ' },
          // No day_range: credit roles count for 45 days and the row check applies that limit.
          { params: 'query=credit&location=India&workplace=remote', maxPages: 4, tag: 'IN:credit' },
          { params: 'query=risk&location=India&workplace=remote', maxPages: 4, tag: 'IN:risk' },
          // FairMoney posts on Workable only
          { params: 'query=FairMoney&workplace=remote', maxPages: 2, tag: 'company:fairmoney' },
        ]
      : (source.queries || ['credit risk', 'data engineer', 'data analyst', 'power bi', 'analytics']).map((q) => ({
          params: `query=${encodeURIComponent(q)}&workplace=remote${queryWindowHours(q) > DATA_MAX_AGE_HOURS ? '' : '&day_range=7'}`,
          maxPages: 5,
          tag: `WW:${q}`,
        }));

    for (const feed of feeds) {
      let pageToken: string | null = null;
      for (let page = 1; page <= feed.maxPages; page += 1) {
        try {
          const url = pageToken
            ? `${source.url}?${feed.params}&pageToken=${encodeURIComponent(pageToken)}`
            : `${source.url}?${feed.params}`;
          const resp = await safeFetchWithRetry(url, { timeoutMs: 12_000 }, 1);
          if (!resp.ok) {
            lastError = `HTTP ${resp.status}`;
            break;
          }
          ok += 1;
          const data = (await resp.json()) as {
            nextPageToken?: string | null;
            jobs?: Array<Record<string, unknown>>;
          };
          const pageJobs = data.jobs || [];
          if (pageJobs.length === 0) break;

          for (const job of pageJobs) {
            const jid = String(job.id || job.url || '');
            if (jid && seen.has(jid)) continue;
            if (jid) seen.add(jid);
            if (String(job.workplace || '').toLowerCase() !== 'remote') continue;
            const postedIso = parseIsoSafe(job.created || job.updated, nowIso);
            const age = ageHours(postedIso, nowMs);
            const title = decodeHtmlEntities(String(job.title || ''));
            if (isTooOldToCollect(age, title)) continue;
            if (!title) continue;
            const compObj = (job.company as { title?: string } | undefined) || {};
            const company = decodeHtmlEntities(String(compObj.title || 'Remote Employer'));
            const desc = cleanHtmlText(
              [job.description, job.requirementsSection, job.benefitsSection]
                .map((p) => String(p || ''))
                .filter(Boolean)
                .join(' ')
            );
            if (!isRelevantRemoteBoardJob(title, desc)) continue;
            const jobUrl = typeof job.url === 'string' ? job.url : '';
            if (!isDirectJobUrl(jobUrl)) continue;

            const locObj = (job.location as { city?: string; subregion?: string; countryName?: string } | undefined) || {};
            const countryName = String(locObj.countryName || '').trim();
            const city = String(locObj.city || '').trim();
            const rawLocs = Array.isArray(job.locations)
              ? job.locations.map((l) => String(l || '').trim()).filter((l) => l && l.toUpperCase() !== 'TELECOMMUTE')
              : [];
            const hasIndia = /\bindia\b/i.test(countryName) || rawLocs.some((l) => /\bindia\b/i.test(l));
            let loc: string;
            if (hasIndia) {
              loc = city && !/\bindia\b/i.test(city) ? `Remote · ${city}, India` : 'Remote · India';
            } else if (!countryName && rawLocs.length === 0) {
              loc = 'Remote · Worldwide';
            } else {
              loc = `Remote · ${countryName || rawLocs.join(', ')}`;
            }
            const hybridOrOnsite = hasHybridOrOnsiteSignal(title, loc, desc);
            const id = canonicalJobId(company, title, desc, `workable:${jid}`);
            rows.push({
              id,
              title,
              company,
              location: hybridOrOnsite ? loc.replace(/^Remote · /, '') : loc,
              is_remote_flag: !hybridOrOnsite,
              description: desc.slice(0, 16000),
              excerpt: desc.slice(0, 680),
              desc_chars: desc.length,
              posted_at: postedIso,
              precision: 'hour',
              posted_source: 'workable',
              posted_text: 'Workable API',
              first_seen: nowIso,
              last_seen: nowIso,
              in_latest_scan: true,
              platforms: ['workable'],
              ats_only: false,
              new_to_source: true,
              sources: [{ platform: 'workable', job_id: jid || id, url: jobUrl, via: [`board:${source.id}`, feed.tag], posted_at: postedIso }],
              apply_url: jobUrl,
            });
          }

          if (!data.nextPageToken) break;
          pageToken = data.nextPageToken;
          await sleep(220);
        } catch (err) {
          lastError = err instanceof Error ? err.message.slice(0, 120) : 'Network error';
          break;
        }
      }
    }

    return ok > 0 ? { rows, state: 'ok' } : { rows: [], state: 'error', error: lastError };
  }

  private async fetchSerperJobs(source: RemoteBoardSourceDef): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const apiKey = process.env.SERPER_API_KEY?.trim();
    if (!apiKey) return { rows: [], state: 'not_configured' };
    const queries = source.queries?.length ? source.queries : ['"credit risk" remote India'];
    const nowIso = new Date().toISOString();
    const seen = new Set<string>();
    const rows: RawJobInput[] = [];
    let ok = 0;
    let lastError: string | undefined;

    for (const q of queries) {
      try {
        const resp = await safeFetch(source.url, {
          method: 'POST',
          headers: { 'X-API-KEY': apiKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({ q, gl: 'in', num: 10 }),
          timeoutMs: 10_000,
        });
        if (!resp.ok) {
          lastError = `HTTP ${resp.status}`;
          continue;
        }
        ok += 1;
        const json = (await resp.json()) as { organic?: Array<{ title?: string; link?: string; snippet?: string }> };
        for (const item of json.organic || []) {
          const rawUrl = String(item.link || '');
          const url = normalizeSourceUrl(rawUrl) || rawUrl;
          if (!url || seen.has(url) || !isDirectJobUrl(url)) continue;
          seen.add(url);
          const title = decodeHtmlEntities(String(item.title || '').replace(/\s*[|\-–]\s*(LinkedIn|Naukri|Indeed|Glassdoor|iimjobs).*$/i, '').trim());
          const snippet = cleanHtmlText(String(item.snippet || ''));
          if (!title || !isRelevantRemoteBoardJob(title, snippet)) continue;
          if (hasHybridOrOnsiteSignal(title, '', snippet)) continue;
          const isRemote = hasPositiveRemoteSignal(title, '', snippet);
          if (!isRemote) continue;
          const company = 'Via Google Search';
          const id = canonicalJobId(company, title, snippet, `serper:${url}`);
          rows.push({
            id,
            title,
            company,
            location: /\bindia\b/i.test(`${title} ${snippet}`) ? 'Remote · India' : 'Remote · Worldwide',
            is_remote_flag: true,
            has_full_jd: snippet.length >= 450,
            description: snippet.slice(0, 16000),
            excerpt: snippet.slice(0, 680),
            desc_chars: snippet.length,
            posted_at: nowIso,
            precision: 'day',
            posted_source: 'serper_jobs',
            posted_text: 'Google Search (Serper)',
            first_seen: nowIso,
            last_seen: nowIso,
            in_latest_scan: true,
            platforms: ['serper_jobs'],
            ats_only: false,
            new_to_source: true,
            sources: [{ platform: 'serper_jobs', job_id: id, url, via: ['board:serper_jobs', q], posted_at: nowIso }],
            apply_url: url,
          });
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message.slice(0, 120) : 'Network error';
      }
    }
    return ok > 0 ? { rows, state: 'ok' } : { rows: [], state: 'error', error: lastError };
  }

  private async fetchAdzuna(source: RemoteBoardSourceDef): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const appId = process.env.ADZUNA_APP_ID?.trim();
    const appKey = process.env.ADZUNA_APP_KEY?.trim();
    if (!appId || !appKey) return { rows: [], state: 'not_configured' };
    const queries = source.queries?.length ? source.queries : ['credit risk remote'];
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const seen = new Set<string>();
    const rows: RawJobInput[] = [];
    let ok = 0;
    let lastError: string | undefined;

    for (const q of queries) {
      try {
        const params = new URLSearchParams({
          app_id: appId,
          app_key: appKey,
          what: q,
          results_per_page: '25',
          sort_by: 'date',
          max_days_old: '14',
        });
        const resp = await safeFetch(`${source.url}?${params.toString()}`, { timeoutMs: 10_000 });
        if (!resp.ok) {
          lastError = `HTTP ${resp.status}`;
          continue;
        }
        ok += 1;
        const json = (await resp.json()) as { results?: Array<Record<string, unknown>> };
        for (const job of json.results || []) {
          const jid = String(job.id || '');
          if (jid && seen.has(jid)) continue;
          if (jid) seen.add(jid);
          const title = decodeHtmlEntities(String(job.title || ''));
          const desc = cleanHtmlText(String(job.description || ''));
          if (!title || !isRelevantRemoteBoardJob(title, desc)) continue;
          const postedIso = parseIsoSafe(job.created, nowIso);
          if (isTooOldToCollect(ageHours(postedIso, nowMs), title)) continue;
          const loc = String((job.location as { display_name?: string } | undefined)?.display_name || 'India');
          if (hasHybridOrOnsiteSignal(title, loc, desc)) continue;
          if (!hasPositiveRemoteSignal(title, loc, desc)) continue;
          const url = String(job.redirect_url || '');
          if (!isDirectJobUrl(url)) continue;
          const company = decodeHtmlEntities(String((job.company as { display_name?: string } | undefined)?.display_name || 'Remote Employer'));
          const id = canonicalJobId(company, title, desc, `adzuna:${jid}`);
          rows.push({
            id,
            title,
            company,
            location: /\bindia\b/i.test(loc) ? `Remote · ${loc}` : `Remote · ${loc}, India`,
            is_remote_flag: true,
            has_full_jd: desc.length >= 450,
            description: desc.slice(0, 16000),
            excerpt: desc.slice(0, 680),
            desc_chars: desc.length,
            posted_at: postedIso,
            precision: 'day',
            posted_source: 'adzuna',
            posted_text: 'Adzuna API',
            first_seen: nowIso,
            last_seen: nowIso,
            in_latest_scan: true,
            platforms: ['adzuna'],
            ats_only: false,
            new_to_source: true,
            sources: [{ platform: 'adzuna', job_id: jid || id, url, via: ['board:adzuna', q], posted_at: postedIso }],
            apply_url: url,
          });
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message.slice(0, 120) : 'Network error';
      }
    }
    return ok > 0 ? { rows, state: 'ok' } : { rows: [], state: 'error', error: lastError };
  }

  private async fetchJooble(source: RemoteBoardSourceDef): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const apiKey = process.env.JOOBLE_API_KEY?.trim();
    if (!apiKey) return { rows: [], state: 'not_configured' };
    const queries = source.queries?.length ? source.queries : ['credit risk remote'];
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const seen = new Set<string>();
    const rows: RawJobInput[] = [];
    let ok = 0;
    let lastError: string | undefined;

    for (const q of queries) {
      try {
        const resp = await safeFetch(`${source.url.replace(/\/+$/, '')}/${encodeURIComponent(apiKey)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ keywords: q, location: 'India', page: 1 }),
          timeoutMs: 10_000,
        });
        if (!resp.ok) {
          lastError = `HTTP ${resp.status}`;
          continue;
        }
        ok += 1;
        const json = (await resp.json()) as { jobs?: Array<Record<string, unknown>> };
        for (const job of json.jobs || []) {
          const url = String(job.link || '');
          const jid = String(job.id || url);
          if (!url || seen.has(jid) || !isDirectJobUrl(url)) continue;
          seen.add(jid);
          const title = decodeHtmlEntities(String(job.title || ''));
          const desc = cleanHtmlText(String(job.snippet || ''));
          if (!title || !isRelevantRemoteBoardJob(title, desc)) continue;
          const postedIso = parseIsoSafe(job.updated, nowIso);
          if (isTooOldToCollect(ageHours(postedIso, nowMs), title)) continue;
          const loc = String(job.location || 'India');
          if (hasHybridOrOnsiteSignal(title, loc, desc)) continue;
          if (!hasPositiveRemoteSignal(title, loc, desc)) continue;
          const company = decodeHtmlEntities(String(job.company || 'Remote Employer'));
          const id = canonicalJobId(company, title, desc, `jooble:${jid}`);
          rows.push({
            id,
            title,
            company,
            location: /\bindia\b/i.test(loc) ? `Remote · ${loc}` : `Remote · ${loc}, India`,
            is_remote_flag: true,
            has_full_jd: desc.length >= 450,
            description: desc.slice(0, 16000),
            excerpt: desc.slice(0, 680),
            desc_chars: desc.length,
            posted_at: postedIso,
            precision: 'day',
            posted_source: 'jooble',
            posted_text: 'Jooble API',
            first_seen: nowIso,
            last_seen: nowIso,
            in_latest_scan: true,
            platforms: ['jooble'],
            ats_only: false,
            new_to_source: true,
            sources: [{ platform: 'jooble', job_id: jid, url, via: ['board:jooble', q], posted_at: postedIso }],
            apply_url: url,
          });
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message.slice(0, 120) : 'Network error';
      }
    }
    return ok > 0 ? { rows, state: 'ok' } : { rows: [], state: 'error', error: lastError };
  }

  private async fetchRemoteBoard(source: RemoteBoardSourceDef): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    switch (source.kind) {
      case 'remotive':
        return this.fetchRemotive(source);
      case 'jobicy':
        return this.fetchJobicy(source);
      case 'himalayas':
        return this.fetchHimalayas(source);
      case 'himalayas_india':
        return this.fetchHimalayasUnfiltered(source, 'country=IN', 35, 'unfiltered:IN');
      case 'himalayas_worldwide':
        return this.fetchHimalayasUnfiltered(source, 'worldwide=true', 18, 'unfiltered:WW');
      case 'workingnomads':
        return this.fetchWorkingNomads(source);
      case 'remoteok':
        return this.fetchRemoteOk(source);
      case 'weworkremotely':
        return this.fetchWeWorkRemotely(source);
      case 'arbeitnow':
        return this.fetchArbeitnow(source);
      case 'realworkfromanywhere':
        return this.fetchRealWorkFromAnywhere(source);
      case 'jobspresso':
        return this.fetchJobspresso(source);
      case 'nodesk':
        return this.fetchNoDesk(source);
      case 'getonboard':
        return this.fetchGetOnBoard(source);
      case 'pythonorg':
        return this.fetchPythonOrg(source);
      case 'landingjobs':
        return this.fetchLandingJobs(source);
      case 'hasjob':
        return this.fetchHasJob(source);
      case 'remotefirstjobs':
        return this.fetchRemoteFirstJobs(source);
      case 'fourdayweek':
        return this.fetchFourDayWeek(source);
      case 'workable_india':
        return this.fetchWorkable(source, true);
      case 'workable_global':
        return this.fetchWorkable(source, false);
      case 'workable_analytics':
        return this.fetchWorkable(source, false);
      case 'serper_jobs':
        return this.fetchSerperJobs(source);
      case 'adzuna':
        return this.fetchAdzuna(source);
      case 'jooble':
        return this.fetchJooble(source);
    }
  }

  // =========================================================================
  // MULTI-BATCH CONCURRENT SCAN EXECUTION & MERGE (12 batches in CI)
  // =========================================================================

  async runBatchScan(
    batch: number,
    totalBatches = 16,
    mode: 'quick' | 'ats' | 'fast' | 'full' = 'full',
    trigger = 'schedule_6h'
  ): Promise<BatchScanOutput> {
    const startedMs = Date.now();
    const startedIso = new Date(startedMs).toISOString();
    const config = this.getConfig();
    const quickMode = mode === 'quick';
    const fastMode = mode === 'fast';

    // Distribute employers evenly across N batches (preserving ATS vs non-ATS balance)
    let batchEmployers: EmployerRecord[];
    let batchRemoteBoards: RemoteBoardSourceDef[];
    if (totalBatches === 3) {
      batchEmployers = config.employers.filter((e, idx) => (e.batch ?? ((idx % 3) + 1)) === batch);
      batchRemoteBoards = (config.search.remote_boards || []).filter((b) => b.batch === batch);
    } else {
      let workdayIdx = 0;
      let otherAtsIdx = 0;
      let nonAtsIdx = 0;
      batchEmployers = config.employers.filter((e) => {
        if (e.ats?.type === 'workday') {
          const hit = (workdayIdx % totalBatches) + 1 === batch;
          workdayIdx += 1;
          return hit;
        }
        if (e.ats) {
          const hit = (otherAtsIdx % totalBatches) + 1 === batch;
          otherAtsIdx += 1;
          return hit;
        }
        const hit = (nonAtsIdx % totalBatches) + 1 === batch;
        nonAtsIdx += 1;
        return hit;
      });
      batchRemoteBoards = (config.search.remote_boards || []).filter(
        (_, idx) => (idx % totalBatches) + 1 === batch
      );
    }

    const batchSkillQueries = config.search.linkedin.skill_queries.filter((sq, idx) => {
      const slot = sq.batch_slot ? ((sq.batch_slot - 1) % totalBatches) + 1 : (idx % totalBatches) + 1;
      return slot === batch;
    });
    const batchAtsEmployers = batchEmployers.filter((e) => Boolean(e.ats));

    const observations: RawJobInput[] = [];
    const queryRecords: QueryStatusRecord[] = [];
    const atsMap: Record<string, AtsStatusRecord> = {};
    const remoteBoardsMap: Record<string, RemoteBoardStatusRecord> = {};

    // 1. Established Non-LinkedIn Remote Job Publishing Boards
    let boardsOk = 0;
    const boardResults = await Promise.all(
      batchRemoteBoards.map(async (source) => {
        const t0 = Date.now();
        try {
          const res = await this.fetchRemoteBoard(source);
          return { source, res, sec: Number(((Date.now() - t0) / 1000).toFixed(1)) };
        } catch (err) {
          return {
            source,
            res: { rows: [], state: 'error', error: err instanceof Error ? err.message.slice(0, 120) : 'Fetch error' },
            sec: Number(((Date.now() - t0) / 1000).toFixed(1)),
          };
        }
      })
    );
    for (const item of boardResults) {
      if (item.res.state === 'ok') boardsOk += 1;
      observations.push(...item.res.rows);
      remoteBoardsMap[item.source.id] = {
        id: item.source.id,
        name: item.source.name,
        kind: item.source.kind,
        batch,
        state: item.res.state,
        returned: item.res.rows.length,
        remote_matched: item.res.rows.filter((r) => r.is_remote_flag).length,
        seconds: item.sec,
        error: item.res.error,
      };
    }

    // 1b. Naukri, iimjobs and hirist job alert emails: one mailbox, so one batch reads it.
    let emailAlerts: EmailAlertStatus | undefined;
    if (batch === 1 && mode !== 'ats') {
      const alerts = await collectEmailAlerts();
      emailAlerts = alerts.status;
      observations.push(...alerts.rows);
    }

    // 2. ATS feeds: fast APIs at concurrency 4, Workday one tenant at a time (skipped in fast mode).
    let atsOk = 0;
    const atsTargets = quickMode
      ? batchAtsEmployers.slice(0, 15)
      : fastMode
        ? batchAtsEmployers.filter((e) => e.ats?.type !== 'workday')
        : batchAtsEmployers;
    const workdayTargets = fastMode ? [] : atsTargets.filter((e) => e.ats?.type === 'workday');
    const fastAtsTargets = atsTargets.filter((e) => e.ats?.type !== 'workday');

    const scanAts = async (emp: EmployerRecord) => {
      const t0 = Date.now();
      const res = await this.fetchAtsForEmployer(emp, quickMode).catch((err: unknown) => ({
        rows: [] as RawJobInput[],
        state: 'error',
        error: err instanceof Error ? err.message.slice(0, 120) : 'Fetch error',
      }));
      if (emp.ats?.type === 'workday') await sleep(1400);
      return { emp, res, sec: Number(((Date.now() - t0) / 1000).toFixed(1)), retried: false };
    };
    const [fastResults, workdayResults] = await Promise.all([
      runWithConcurrency(fastAtsTargets, 4, scanAts),
      runWithConcurrency(workdayTargets, 1, scanAts),
    ]);

    // 3. Re-read shortlisted postings to see which are still open, before LinkedIn searches use the rate limit.
    const openChecks = quickMode || fastMode ? [] : await this.checkOpenPostings(batch, totalBatches, config);

    // 4. Build archive-JD cache & pending unread-JD priority queue, then run LinkedIn searches.
    const cachedDetails = new Map<string, CachedLinkedinDetail>();
    for (const j of Object.values(this.store.jobs)) {
      if ((j.description?.length ?? 0) < 450) continue;
      for (const s of j.sources || []) {
        const lid = this.linkedinJobId(s);
        if (lid && !cachedDetails.has(lid)) {
          cachedDetails.set(lid, {
            description: j.description!,
            posted_at: j.posted_at ?? null,
            applicants_text: j.applicants_text ?? null,
            applicants_n: j.applicants_n ?? null,
            seniority_level: j.seniority_level ?? null,
            employment_type: j.employment_type ?? null,
            industries: j.industries ?? null,
          });
        }
      }
    }
    const pendingAll = readJson<string[]>(this.pendingJdPath, []);
    const batchPending = Array.isArray(pendingAll)
      ? pendingAll.filter((_, idx) => (idx % totalBatches) + 1 === batch)
      : [];

    const liResult = await scanLinkedinBatch({
      skillQueries: batchSkillQueries,
      mode,
      cachedDetails,
      priorityJobIds: batchPending,
    });
    observations.push(...liResult.rows);
    queryRecords.push(...liResult.queries);
    const liAttempted = liResult.attempted;
    const liOk = liResult.ok;

    // 5. Second try, minutes later, for portals that failed or were cut off the first time.
    if (!quickMode) {
      for (const item of [...fastResults, ...workdayResults].filter((w) => needsSecondTry(w.res.state))) {
        const again = await scanAts(item.emp);
        item.res = mergeTries(item.res, again.res);
        item.sec = Number((item.sec + again.sec).toFixed(1));
        item.retried = true;
      }
    }

    for (const item of [...fastResults, ...workdayResults]) {
      if (item.res.state === 'ok') atsOk += 1;
      observations.push(...item.res.rows);
      const remoteMatched = item.res.rows.filter((row) => row.is_remote_flag).length;
      atsMap[item.emp.id] = {
        name: item.emp.name,
        type: item.emp.ats?.type || 'unknown',
        state: item.res.state,
        returned: item.res.rows.length,
        remote_matched: remoteMatched,
        qualified_primary: remoteMatched,
        qualified_secondary: remoteMatched,
        seconds: item.sec,
        requests: 1,
        previously_verified: true,
        error: item.res.error,
        ...(item.retried ? { retried: true } : {}),
      };
    }

    const finishedMs = Date.now();
    const totalOk = atsOk + boardsOk + liOk;
    const totalAttempted = atsTargets.length + batchRemoteBoards.length + liAttempted;
    const state: 'ok' | 'partial' | 'failed' =
      totalOk === totalAttempted ? 'ok' : totalOk > 0 ? 'partial' : 'failed';

    const batchSummary: BatchSummaryRecord = {
      batch,
      total_batches: totalBatches,
      state,
      started: startedIso,
      finished: new Date(finishedMs).toISOString(),
      duration_seconds: Math.max(1, Math.round((finishedMs - startedMs) / 1000)),
      employers_assigned: batchEmployers.length,
      ats_attempted: atsTargets.length,
      ats_ok: atsOk,
      remote_boards_attempted: batchRemoteBoards.length,
      remote_boards_ok: boardsOk,
      linkedin_queries_attempted: liAttempted,
      linkedin_queries_ok: liOk,
      observations: observations.length,
    };

    console.log(
      `[Batch ${batch}/${totalBatches} · ${trigger}] employers=${batchEmployers.length} ats=${atsOk}/${atsTargets.length} boards=${boardsOk}/${batchRemoteBoards.length} li=${liOk}/${liAttempted} liDetails=${liResult.detailsRead} liCached=${liResult.detailsCached} liKept=${liResult.rows.length} liVerify=${liResult.toVerify} liRetry=${liResult.recovered}/${liResult.retried} liCut=${liResult.cutShort}>${liResult.unfinished} liDrop=${liResult.dropped.hybrid}h/${liResult.dropped.geo}g/${liResult.dropped.noRemote}nr obs=${observations.length} duration=${batchSummary.duration_seconds}s`
    );

    return {
      batch: batchSummary,
      observations,
      queries: queryRecords,
      ats: atsMap,
      remote_boards: remoteBoardsMap,
      linkedin_details: {
        read: liResult.detailsRead,
        cached: liResult.detailsCached,
        failed: liResult.detailsFailed,
        unread: Math.max(0, liResult.rows.length - liResult.detailsRead - liResult.detailsCached - liResult.detailsFailed),
        retried: liResult.retried,
        recovered: liResult.recovered,
      },
      linkedin_failed_ids: liResult.failedJobIds,
      linkedin_throttle_events: liResult.throttleEvents,
      open_checks: openChecks,
      ...(emailAlerts ? { email_alerts: emailAlerts } : {}),
    };
  }

  private async checkOpenPostings(batch: number, totalBatches: number, config: SiteConfig): Promise<PostingCheck[]> {
    const scorer = new RemoteCreditRiskScorer(config.scoring, config.employers, config.verticals);
    const scored = Object.values(this.store.jobs).map((j) => scorer.score(j));
    const checks: PostingCheck[] = [];
    for (const job of selectOpenChecks(scored, batch, totalBatches)) {
      const res = await this.checkPosting(job, config);
      checks.push({
        id: job.id,
        state: res.state,
        checked_at: new Date().toISOString(),
        ...(job.excluded === 'verify_remote' && res.description ? { description: res.description.slice(0, 16000) } : {}),
      });
      await sleep(500);
    }
    return checks;
  }

  /** Open if any source still serves the posting; closed only if every source that can be checked says so. */
  private async checkPosting(
    job: RawJobInput,
    config: SiteConfig
  ): Promise<{ state: PostingState; description?: string }> {
    let sawClosed = false;
    let sawUnknown = false;
    for (const src of job.sources || []) {
      const linkedinId = this.linkedinJobId(src);
      const res = linkedinId
        ? await checkLinkedinPosting(linkedinId)
        : { state: await this.checkSource(src, config).catch((): PostingState => 'unknown') };
      if (res.state === 'open') return res;
      if (res.state === 'closed') sawClosed = true;
      else sawUnknown = true;
    }
    return { state: sawClosed && !sawUnknown ? 'closed' : 'unknown' };
  }

  private linkedinJobId(src: RawJobInput['sources'][number]): string | null {
    if (src.platform.toLowerCase() !== 'linkedin') return null;
    if (/^\d+$/.test(src.job_id || '')) return src.job_id!;
    return src.url.match(/\/jobs\/view\/(?:[^/?]*-)?(\d+)/)?.[1] ?? null;
  }

  private async checkSource(src: RawJobInput['sources'][number], config: SiteConfig): Promise<PostingState> {
    const platform = src.platform.toLowerCase();
    const jobId = src.job_id || '';
    const fromHttp = (status: number): PostingState =>
      status === 404 || status === 410 ? 'closed' : status >= 200 && status < 300 ? 'open' : 'unknown';
    const empId = (src.via || []).find((v) => v.startsWith('ats:'))?.slice(4);
    const ats = config.employers.find((e) => e.id === empId)?.ats;
    if (!ats) return 'unknown'; // Job boards have no reliable per-posting status

    if (platform === 'workday' && ats.host && ats.site) {
      const host = ats.host.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
      const extPath = src.url.match(/\/job\/.+$/)?.[0].split('?')[0];
      if (!extPath) return 'unknown';
      const resp = await safeFetch(
        `https://${host}/wday/cxs/${encodeURIComponent(host.split('.')[0])}/${encodeURIComponent(ats.site)}${extPath}`,
        { headers: { Accept: 'application/json' }, timeoutMs: 8500 }
      );
      if (!resp.ok) return fromHttp(resp.status);
      const info = ((await resp.json()) as { jobPostingInfo?: { canApply?: boolean } }).jobPostingInfo;
      return info ? (info.canApply === false ? 'closed' : 'open') : 'unknown';
    }
    if (platform === 'oracle' && ats.host && ats.site && jobId) {
      const host = `https://${ats.host.replace(/^https?:\/\//i, '').replace(/\/+$/, '')}`;
      const detail = await this.fetchOracleDetail(host, ats.site, jobId);
      return detail.missing ? 'closed' : detail.description ? 'open' : 'unknown';
    }
    if (platform === 'greenhouse' && ats.board && jobId) {
      const url = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(ats.board)}/jobs/${encodeURIComponent(jobId)}`;
      return fromHttp((await safeFetch(url, { timeoutMs: 8000 })).status);
    }
    return 'unknown';
  }

  private mergeObservationsIntoArchive(newObservations: RawJobInput[], touched: Set<string>): number {
    const nowIso = new Date().toISOString();
    const isLinkedinView = (u?: string | null) =>
      Boolean(u && /(?:^|\.)linkedin\.com\/(?:comm\/)?jobs\/view\/\d+/i.test(u));
    let mergedNew = 0;

    const bySourceId = new Map<string, string>();
    const bySourceUrl = new Map<string, string>();
    const byRoleKey = new Map<string, string>();

    const indexExisting = (job: RawJobInput) => {
      for (const s of job.sources || []) {
        const plat = (s.platform || '').toLowerCase();
        if (s.job_id) bySourceId.set(`${plat}:${s.job_id}`, job.id);
        const nu = normalizeSourceUrl(s.url);
        if (nu && isDirectJobUrl(nu)) bySourceUrl.set(nu, job.id);
      }
      const appNu = normalizeSourceUrl(job.apply_url);
      if (appNu && isDirectJobUrl(appNu)) bySourceUrl.set(appNu, job.id);
      const rk = computeRoleKey(job);
      if (rk.mergeable) byRoleKey.set(rk.role_key, job.id);
    };
    for (const j of Object.values(this.store.jobs)) indexExisting(j);

    for (const rawObs of newObservations) {
      const obsDirectRaw = resolveDirectApplyUrl(rawObs);
      if (!obsDirectRaw) continue;
      const obsDirect = normalizeSourceUrl(obsDirectRaw) || obsDirectRaw;
      const normSources = (rawObs.sources || []).map((s) => ({
        ...s,
        url: normalizeSourceUrl(s.url) || s.url,
      }));
      const obs: RawJobInput = {
        ...rawObs,
        apply_url: obsDirect,
        sources: normSources,
        locations: Array.from(new Set([rawObs.location, ...(rawObs.locations || [])].filter(Boolean))),
        alt_ids: Array.from(new Set((rawObs.alt_ids || []).filter((aid) => aid && aid !== rawObs.id))),
      };
      const obsRk = computeRoleKey(obs);
      obs.role_key = obsRk.role_key;

      let matchId: string | null = this.store.jobs[obs.id] ? obs.id : null;
      if (!matchId) {
        for (const s of obs.sources) {
          const plat = (s.platform || '').toLowerCase();
          if (s.job_id) {
            const hit = bySourceId.get(`${plat}:${s.job_id}`);
            if (hit && this.store.jobs[hit]) {
              matchId = hit;
              break;
            }
          }
        }
      }
      if (!matchId) {
        for (const s of obs.sources) {
          const nu = normalizeSourceUrl(s.url);
          if (nu && isDirectJobUrl(nu)) {
            const hit = bySourceUrl.get(nu);
            if (hit && this.store.jobs[hit]) {
              matchId = hit;
              break;
            }
          }
        }
      }
      if (!matchId && isDirectJobUrl(obsDirect)) {
        const hit = bySourceUrl.get(obsDirect);
        if (hit && this.store.jobs[hit]) matchId = hit;
      }
      if (!matchId && obsRk.mergeable) {
        const hit = byRoleKey.get(obsRk.role_key);
        if (hit && this.store.jobs[hit]) matchId = hit;
      }

      if (!matchId) {
        obs.cities = extractCities(obs.locations || []);
        const postedMeta = bestPostedAndRepost(obs);
        obs.posted_at = postedMeta.posted_at;
        obs.original_posted_at = postedMeta.original_posted_at;
        obs.reposted = postedMeta.reposted;
        this.store.jobs[obs.id] = obs;
        touched.add(obs.id);
        indexExisting(obs);
        mergedNew += 1;
      } else {
        const existing = this.store.jobs[matchId];
        touched.add(existing.id);
        existing.last_seen = nowIso;
        existing.in_latest_scan = true;
        if (obs.id !== existing.id) {
          existing.alt_ids = Array.from(
            new Set([...(existing.alt_ids || []), obs.id, ...(obs.alt_ids || [])].filter((a) => a && a !== existing.id))
          );
        }
        existing.locations = Array.from(
          new Set([existing.location, ...(existing.locations || []), ...(obs.locations || [])].filter(Boolean))
        );
        existing.cities = extractCities(existing.locations);
        existing.is_remote_flag = Boolean(existing.is_remote_flag || obs.is_remote_flag);
        if ((obs.description?.length ?? 0) > (existing.description?.length ?? 0)) {
          existing.description = obs.description;
          existing.excerpt = obs.excerpt;
          existing.desc_chars = obs.desc_chars;
        }
        existing.location = pickPrimaryLocation(existing.locations, existing.title, existing.description || '');
        const exValid = isDirectJobUrl(existing.apply_url);
        if (!exValid || (isLinkedinView(existing.apply_url) && !isLinkedinView(obsDirect))) {
          existing.apply_url = obsDirect;
        }
        if (typeof obs.applicants_n === 'number') existing.applicants_n = obs.applicants_n;
        if (obs.applicants_text) existing.applicants_text = obs.applicants_text;
        if (obs.seniority_level) existing.seniority_level = obs.seniority_level;
        if (obs.employment_type) existing.employment_type = obs.employment_type;
        if (obs.industries) existing.industries = obs.industries;
        if (obs.remote_hint) existing.remote_hint = obs.remote_hint;
        if (obs.employer_workplace !== undefined) existing.employer_workplace = obs.employer_workplace;
        // Listed again by a live source, so an earlier closure no longer holds.
        existing.closed = obs.closed === true;
        if (!existing.closed) existing.closed_at = null;
        for (const p of obs.platforms) {
          if (!existing.platforms.includes(p)) existing.platforms.push(p);
        }
        existing.skill_hits = Array.from(new Set([...(existing.skill_hits || []), ...(obs.skill_hits || [])]));
        for (const s of obs.sources) {
          const nu = normalizeSourceUrl(s.url) || s.url;
          const dupSrc = existing.sources.find((ex) =>
            s.job_id && ex.job_id
              ? ex.platform === s.platform && ex.job_id === s.job_id
              : ex.platform === s.platform && (normalizeSourceUrl(ex.url) || ex.url) === nu
          );
          if (!dupSrc) {
            existing.sources.push({ ...s, url: nu });
          } else {
            dupSrc.via = Array.from(new Set([...(dupSrc.via || []), ...(s.via || [])]));
            if (s.reposted) dupSrc.reposted = true;
          }
        }
        const postedMeta = bestPostedAndRepost(existing);
        existing.posted_at = postedMeta.posted_at;
        existing.original_posted_at = postedMeta.original_posted_at;
        existing.reposted = postedMeta.reposted;
        existing.role_key = computeRoleKey(existing).role_key;
        indexExisting(existing);
      }
    }
    return mergedNew;
  }

  private pruneArchiveIfOversized(scoredJobs: ScoredJobRecord[], retainDays: number): void {
    const MAX_ARCHIVE = 8000;
    const MAX_EXCLUDED = 2000;
    const cutoffMs = Date.now() - retainDays * 86_400_000;

    // Never prune qualified roles (!j.excluded). Cap excluded rows so irrelevant/geo_restricted
    // noise never crowds out qualified roles or slows down GitHub Pages loads.
    const exclusionPriority = (reason: string | null): number => {
      if (reason === 'irrelevant' || reason === 'stale_posting') return 0;
      if (reason === 'geo_restricted') return 1;
      if (reason === 'verify_remote') return 3;
      return 2; // Preserve non_remote / below_threshold audit samples longer
    };
    const candidates = scoredJobs
      .filter((j) => Boolean(j.excluded))
      .sort((a, b) => {
        const pDiff = exclusionPriority(a.excluded) - exclusionPriority(b.excluded);
        if (pDiff !== 0) return pDiff;
        return Date.parse(a.last_seen || a.first_seen) - Date.parse(b.last_seen || b.first_seen);
      });

    let excludedCount = candidates.length;
    for (const j of candidates) {
      const totalCount = Object.keys(this.store.jobs).length;
      if (totalCount <= MAX_ARCHIVE && excludedCount <= MAX_EXCLUDED) break;
      const seenMs = Date.parse(j.last_seen || j.first_seen);
      if (Number.isNaN(seenMs) || seenMs < cutoffMs || excludedCount > MAX_EXCLUDED || totalCount > MAX_ARCHIVE) {
        if (this.store.jobs[j.id]) {
          delete this.store.jobs[j.id];
          excludedCount -= 1;
        }
      }
    }
  }

  mergeBatchResults(
    batchOutputs: BatchScanOutput[],
    mode: 'quick' | 'ats' | 'fast' | 'full' = 'full',
    trigger = 'schedule_6h'
  ) {
    const config = this.getConfig();
    const scorer = new RemoteCreditRiskScorer(config.scoring, config.employers, config.verticals);

    const touched = new Set<string>();
    this.purgeInvalidAndSeedJobs();
    const preDedup = this.dedupArchive(touched);

    const sortedBatches = [...batchOutputs].sort((a, b) => a.batch.batch - b.batch.batch);
    const allObservations = sortedBatches.flatMap((b) => b.observations);
    const isFullMerge = mode === 'full' && sortedBatches.length >= 3;
    if (isFullMerge) {
      // Without this every role ever archived kept claiming to be in the latest scan.
      for (const job of Object.values(this.store.jobs)) job.in_latest_scan = false;
    }
    const mergedNew = this.mergeObservationsIntoArchive(allObservations, touched);
    const postDedup = this.dedupArchive(touched);
    const openChecks = sortedBatches.flatMap((b) => b.open_checks || []);
    const openCheckResult = applyOpenChecks(this.store.jobs, openChecks);
    const totalDedupMerged = preDedup.mergedCount + postDedup.mergedCount;

    // Persist failed LinkedIn JD IDs for front-of-queue hydration on the next full run
    if (mode === 'full') {
      const nextPending = Array.from(
        new Set(sortedBatches.flatMap((b) => b.linkedin_failed_ids || []).filter((id) => /^\d+$/.test(id)))
      ).slice(0, 160);
      writeJson(this.pendingJdPath, nextPending);
    }

    const totalLiDetails = mode === 'fast'
      ? this.store.status.sources.linkedin.details ?? { read: 0, failed: 0, unread: 0, retried: 0, recovered: 0 }
      : sortedBatches.reduce(
          (acc, b) => ({
            read: acc.read + (b.linkedin_details?.read ?? 0),
            failed: acc.failed + (b.linkedin_details?.failed ?? 0),
            unread: acc.unread + (b.linkedin_details?.unread ?? 0),
            retried: acc.retried + (b.linkedin_details?.retried ?? 0),
            recovered: acc.recovered + (b.linkedin_details?.recovered ?? 0),
          }),
          { read: 0, failed: 0, unread: 0, retried: 0, recovered: 0 }
        );
    const totalLiThrottle = mode === 'fast'
      ? this.store.status.sources.linkedin.throttle_events ?? 0
      : sortedBatches.reduce((sum, b) => sum + (b.linkedin_throttle_events ?? 0), 0);

    // Rebuild status maps fresh on full multi-batch merges; preserve LinkedIn & Workday in fast mode.
    const queryRecords: QueryStatusRecord[] = isFullMerge ? [] : [...this.store.status.queries];
    let atsMap: Record<string, AtsStatusRecord> = isFullMerge ? {} : { ...this.store.status.ats };
    const remoteBoardsMap: Record<string, RemoteBoardStatusRecord> = isFullMerge || mode === 'fast'
      ? {}
      : { ...(this.store.status.remote_boards || {}) };

    for (const bo of sortedBatches) {
      for (const q of bo.queries) {
        const idx = queryRecords.findIndex((ex) => ex.id === q.id);
        if (idx >= 0) queryRecords[idx] = q;
        else queryRecords.push(q);
      }
      Object.assign(atsMap, bo.ats);
      Object.assign(remoteBoardsMap, bo.remote_boards);
    }

    const finishedMs = Date.now();
    atsMap = stampLastAnswered(
      atsMap,
      this.store.status.ats,
      this.store.status.finished,
      new Date(finishedMs).toISOString()
    );
    const startedMs = sortedBatches.length > 0
      ? Math.min(...sortedBatches.map((b) => Date.parse(b.batch.started) || finishedMs))
      : finishedMs;
    const startedIso = new Date(startedMs).toISOString();

    let scoredJobs = Object.values(this.store.jobs)
      .map((j) => scorer.score(j, finishedMs))
      .sort((a, b) => {
        if (Boolean(a.excluded) !== Boolean(b.excluded)) return a.excluded ? 1 : -1;
        return (b.score?.total ?? 0) - (a.score?.total ?? 0);
      });

    this.pruneArchiveIfOversized(scoredJobs, config.scoring.windows.retain_days);
    scoredJobs = Object.values(this.store.jobs)
      .map((j) => scorer.score(j, finishedMs))
      .sort((a, b) => {
        if (Boolean(a.excluded) !== Boolean(b.excluded)) return a.excluded ? 1 : -1;
        return (b.score?.total ?? 0) - (a.score?.total ?? 0);
      });

    const funnel = computeFunnel(
      scoredJobs,
      this.store.status.funnel.observations + allObservations.length,
      finishedMs,
      config.scoring.windows.primary_hours,
      config.scoring.windows.secondary_hours
    );

    const allLiOk = queryRecords.filter((q) => q.state === 'ok').length;
    const allAtsOk = Object.values(atsMap).filter((a) => a.state === 'ok').length;
    const allAtsTotal = Object.keys(atsMap).length;
    const workdayRecords = Object.values(atsMap).filter((a) => a.type === 'workday');
    const workdayCoverage = portalCoverage(Object.fromEntries(workdayRecords.map((a, i) => [i, a])), finishedMs);
    const coverage = portalCoverage(atsMap, finishedMs);
    const allBoardsOk = Object.values(remoteBoardsMap).filter((b) => b.state === 'ok').length;
    const allBoardsTotal = Object.keys(remoteBoardsMap).length;
    const totalDuration = Math.max(1, Math.round((finishedMs - startedMs) / 1000));

    const phases: PhaseRecord[] = [
      {
        id: 1,
        name: `LinkedIn Remote Searches (credit titles by city first · ${sortedBatches.length} batches)`,
        state: allLiOk === queryRecords.length ? 'ok' : allLiOk > 0 ? 'partial' : 'failed',
        started: startedIso,
        seconds: Math.max(...sortedBatches.map((b) => b.batch.duration_seconds), 0),
        queries: queryRecords.length,
        completed: allLiOk,
        attempted: queryRecords.length,
        window_hours: CREDIT_MAX_AGE_HOURS,
        descriptions: totalLiDetails,
        note: `${totalLiDetails.read} full LinkedIn JDs read, ${totalLiDetails.failed} could not be loaded (${totalLiThrottle} throttle events). ${'recovered' in totalLiDetails ? totalLiDetails.recovered ?? 0 : 0} of ${'retried' in totalLiDetails ? totalLiDetails.retried ?? 0 : 0} unread credit JDs loaded on a later try. ${funnel.verify_remote ?? 0} credit roles listed to verify`,
      },
      {
        id: 2,
        name: 'Established Remote Job Boards (Workable India/Global, Himalayas Unfiltered, Jobicy Unified, WWR, RemoteOK, 4dayweek Full-JD, etc.)',
        state: allBoardsOk === allBoardsTotal ? 'ok' : allBoardsOk > 0 ? 'partial' : 'failed',
        started: startedIso,
        portals: allBoardsTotal,
        responded: allBoardsOk,
      },
      {
        id: 3,
        name: 'Naukri, iimjobs and hirist (from your job alert emails)',
        ...emailAlertPhase(sortedBatches.find((b) => b.email_alerts)?.email_alerts),
      },
      {
        id: 4,
        name: `Public Career-Portal (ATS) Remote Feeds (6 vendors · ${sortedBatches.length} batches)`,
        state: allAtsOk === allAtsTotal ? 'ok' : allAtsOk > 0 ? 'partial' : 'failed',
        started: startedIso,
        portals: allAtsTotal,
        responded: coverage.answered,
        note: `${coverage.answered24h} answered in the last 24h. Workday: ${workdayCoverage.answered} of ${workdayRecords.length} answered, ${workdayCoverage.partial} of them only in part; the rest refused automated requests`,
      },
      {
        id: 5,
        name: 'Deduplication, JD Tool Parsing & Vertical Tagging',
        state: 'ok',
        seconds: 0.5,
        unique_roles: Object.keys(this.store.jobs).length,
        note: `${mergedNew} new roles merged, ${totalDedupMerged} duplicates collapsed from ${allObservations.length} observations across ${sortedBatches.length} batches; ${openChecks.length} postings re-checked: ${openCheckResult.confirmed} open, ${openCheckResult.closed} closed`,
      },
      {
        id: 6,
        name: 'SAS > SQL > Python > Excel Scoring & Digest',
        state: 'ok',
        seconds: 0.3,
      },
    ];

    const nextHistory = [
      ...this.store.status.history,
      {
        started: startedIso,
        duration_seconds: totalDuration,
        trigger: `${trigger}_${mode}_${sortedBatches.length}batch`,
        qualified_primary: funnel.qualified_primary,
        qualified_secondary: funnel.qualified_secondary,
        linkedin_ok: allLiOk,
        linkedin_queries: queryRecords.length,
        ats_ok: allAtsOk,
        observations: allObservations.length,
      },
    ].slice(-45);

    this.store.status = {
      ...this.store.status,
      state: 'complete',
      started: startedIso,
      finished: new Date(finishedMs).toISOString(),
      duration_seconds: totalDuration,
      trigger: `${trigger}_${mode}_${sortedBatches.length}batch`,
      auto_schedule_enabled: this.store.auto_schedule_enabled,
      next_auto_run: this.store.auto_schedule_enabled ? nextScheduledRunUtc(new Date(finishedMs)).toISOString() : null,
      phases,
      sources: {
        ...this.store.status.sources,
        linkedin: {
          ...this.store.status.sources.linkedin,
          queries: queryRecords.length,
          ok: allLiOk,
          throttle_events: totalLiThrottle,
          details: totalLiDetails,
          state: allLiOk === queryRecords.length ? 'ok' : allLiOk > 0 ? 'partial' : 'failed',
        },
        ats: {
          configured: allAtsTotal,
          ok: allAtsOk,
          answered: coverage.answered,
          answered_24h: coverage.answered24h,
          state: allAtsOk === allAtsTotal ? 'ok' : allAtsOk > 0 ? 'partial' : 'failed',
        },
        remote_boards: {
          configured: allBoardsTotal,
          ok: allBoardsOk,
          state: allBoardsOk === allBoardsTotal ? 'ok' : allBoardsOk > 0 ? 'partial' : 'failed',
        },
      },
      funnel,
      queries: queryRecords,
      ats: atsMap,
      remote_boards: remoteBoardsMap,
      batches: sortedBatches.map((b) => b.batch),
      history: nextHistory,
      coverage_note:
        `${sortedBatches.length}-batch scan: ${allAtsTotal} career-portal feeds, ${allBoardsTotal} remote job boards, and ${queryRecords.length} LinkedIn remote searches with credit titles first. Credit risk roles count for 45 days, data/BI for 7.`,
    };

    this.store.digest = buildDigestMarkdown(scoredJobs, this.store.status, config);
    this.persist(scoredJobs, config);

    return {
      started: true,
      batches_merged: sortedBatches.length,
      new_roles: mergedNew,
      observations: allObservations.length,
      archive_size: Object.keys(this.store.jobs).length,
      ats_ok: allAtsOk,
      ats_total: allAtsTotal,
      remote_boards_ok: allBoardsOk,
      remote_boards_total: allBoardsTotal,
    };
  }

  // Single-process live scan (used by local Express UI server)
  async runLiveScan(mode: 'quick' | 'ats' | 'fast' | 'full' = 'quick', trigger = 'manual') {
    if (this.progress.running) {
      return { started: false, reason: 'Scan already in progress' };
    }

    const startedMs = Date.now();
    this.progress = {
      running: true,
      mode,
      started_at: new Date(startedMs).toISOString(),
      current_phase: 'Running 3-batch Remote Credit Risk Analytics scan',
      completed_steps: 0,
      total_steps: 3,
      live_observations: 0,
      last_error: null,
    };

    try {
      const outputs: BatchScanOutput[] = [];
      for (const batch of [1, 2, 3] as const) {
        this.progress.current_phase = `Batch ${batch}/3 · Scanning employers, remote boards & ATS feeds`;
        const out = await this.runBatchScan(batch, 3, mode, trigger);
        outputs.push(out);
        this.progress.completed_steps = batch;
        this.progress.live_observations += out.observations.length;
      }
      const merged = this.mergeBatchResults(outputs, mode, trigger);
      this.progress.current_phase = 'Complete';
      return merged;
    } catch (err) {
      this.progress.last_error = err instanceof Error ? err.message : 'Scan failed';
      throw err;
    } finally {
      this.progress.running = false;
    }
  }
}

import fs from 'node:fs';
import path from 'node:path';
import * as cheerio from 'cheerio';
import type {
  AtsStatusRecord,
  BatchSummaryRecord,
  EmployerRecord,
  PhaseRecord,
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
  nextScheduledRunUtc,
  normCompany,
  normTitle,
  parseRelativeBounds,
  stableId,
} from '../scanner/scoring';
import { buildDigestMarkdown, buildSeedDataset, computeFunnel } from '../scanner/seed';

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
]);

function isAllowedExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (ALLOWED_EXACT_HOSTS.has(host)) return true;
    if (host.endsWith('.myworkdayjobs.com')) return true;
    if (host.endsWith('.oraclecloud.com')) return true;
    return false;
  } catch {
    return false;
  }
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

const RELEVANT_TITLE_RE =
  /credit|risk|model|quant|ifrs|basel|\becl\b|cecl|ccar|scorecard|analytics|data scien|impairment|stress|portfolio|policy/i;
const REMOTE_HINT_RE = /\bremote\b|work from home|\bwfh\b|anywhere|distributed|telecommut|virtual/i;
const REMOTE_BOARD_TITLE_HINT_RE = /\banalyst\b|\banalytics\b|\bdata scien|\bquant\b/i;
const REMOTE_BOARD_DESC_CREDIT_RE =
  /credit risk|credit analytics|scorecard|ifrs ?9|basel|\bsas\b|loss forecast|underwriting|model validation|\bcecl\b|\becl\b/i;

function isRelevantRemoteBoardJob(title: string, description: string): boolean {
  if (RELEVANT_TITLE_RE.test(title)) return true;
  if (REMOTE_BOARD_TITLE_HINT_RE.test(title) && REMOTE_BOARD_DESC_CREDIT_RE.test(description)) return true;
  return false;
}

function cleanHtmlText(html: string): string {
  if (!html) return '';
  const $ = cheerio.load(html);
  return $.text().replace(/\s+/g, ' ').trim();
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
  mode: 'quick' | 'ats' | 'full' | null;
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
}

export class ScannerRepository {
  private archivePath = safePath(STATE_DIR, 'archive.json');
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
    if (existing && existing.schema === 2 && existing.jobs && Object.keys(existing.jobs).length > 0) {
      this.store = existing;
      this.store.status.next_auto_run = nextScheduledRunUtc().toISOString();
    } else {
      const cfg = buildSiteConfig(DEFAULT_SCORING_CONFIG, true);
      const seeded = buildSeedDataset(cfg);
      const jobMap: Record<string, RawJobInput> = {};
      for (const r of seeded.rawJobs) {
        jobMap[r.id] = r;
      }
      this.store = {
        schema: 2,
        scoring: cfg.scoring,
        auto_schedule_enabled: true,
        jobs: jobMap,
        status: seeded.status,
        digest: seeded.digest,
      };
      this.persist(seeded.scoredJobs, cfg);
    }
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
    writeJson(this.archivePath, this.store);
    writeJson(this.jobsPath, { generated_at: generatedAt, jobs: scoredJobs });
    writeJson(this.statusPath, this.store.status);
    writeJson(this.configPath, config);

    // Also emit static bootstrap bundle for GitHub Pages hosting
    const publicDataDir = path.resolve(ROOT_DIR, 'public', 'data');
    fs.mkdirSync(publicDataDir, { recursive: true });
    writeJson(safePath(publicDataDir, 'bootstrap.json'), {
      config,
      status: this.store.status,
      jobs: scoredJobs,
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
    tool_points?: Partial<Record<'SAS' | 'SQL' | 'Python' | 'Excel', number>>;
    threshold?: number;
  }) {
    const nextScoring: ScoringConfig = JSON.parse(JSON.stringify(this.store.scoring));
    if (typeof patch.remote_only === 'boolean') {
      nextScoring.remote_only = patch.remote_only;
    }
    if (typeof patch.threshold === 'number' && patch.threshold >= 30 && patch.threshold <= 90) {
      nextScoring.threshold = Math.round(patch.threshold);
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

  rescore() {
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
    return this.getBootstrap();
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
    const terms = quickMode ? ['credit risk'] : ['credit risk', 'risk analytics'];
    const wdHeaders: Record<string, string> = {
      Accept: 'application/json',
      Origin: `https://${cleanHost}`,
      Referer: `https://${cleanHost}/${site}`,
    };

    const seenPaths = new Set<string>();
    const pending: Array<{ title: string; loc: string; extPath: string; postedText: string; reqId: string }> = [];
    let lastError: string | undefined;
    let okResponses = 0;

    for (const term of terms) {
      const resp = await safeFetch(`${root}/jobs`, {
        method: 'POST',
        headers: { ...wdHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ appliedFacets: {}, limit: 20, offset: 0, searchText: term }),
        timeoutMs: 9000,
      });
      if (!resp.ok) {
        lastError = `HTTP ${resp.status}`;
        if (resp.status === 429) return { rows: [], state: 'throttled', error: lastError };
        continue;
      }
      okResponses += 1;
      const data = (await resp.json()) as { jobPostings?: Array<Record<string, unknown>> };
      for (const post of data.jobPostings || []) {
        const extPath = String(post.externalPath || '');
        if (!extPath || seenPaths.has(extPath)) continue;
        seenPaths.add(extPath);
        const title = String(post.title || '');
        if (!RELEVANT_TITLE_RE.test(title)) continue;
        const loc = String(post.locationsText || '');
        const bullets = Array.isArray(post.bulletFields) ? post.bulletFields : [];
        const reqId = String(bullets[0] || extPath.split('_').pop() || extPath);
        const postedText = String(post.postedOn || 'Recent');
        pending.push({ title, loc, extPath, postedText, reqId });
      }
    }

    if (okResponses === 0) {
      return { rows: [], state: lastError ? 'error' : 'unexpected_response', error: lastError };
    }

    const rows: RawJobInput[] = [];
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const detailLimit = quickMode ? 2 : 5;

    for (let i = 0; i < pending.length; i += 1) {
      const item = pending[i];
      let desc = '';
      let remoteType = '';
      let loc = item.loc;
      let postedIso = nowIso;
      let precision: 'hour' | 'day' | 'coarse' = 'day';
      let url = `https://${cleanHost}/${site}${item.extPath}`;

      const rel = parseRelativeBounds(item.postedText);
      if (rel) {
        postedIso = new Date(nowMs - ((rel.low + rel.high) / 2) * 3_600_000).toISOString();
        precision = rel.precision;
      }

      if (i < detailLimit) {
        try {
          const dResp = await safeFetch(`${root}${item.extPath}`, {
            headers: wdHeaders,
            timeoutMs: 7000,
          });
          if (dResp.ok) {
            const dJson = (await dResp.json()) as { jobPostingInfo?: Record<string, unknown> };
            const info = dJson.jobPostingInfo || {};
            if (info.jobDescription) desc = cleanHtmlText(String(info.jobDescription));
            if (info.remoteType) remoteType = String(info.remoteType);
            if (info.location) loc = String(info.location);
            if (info.externalUrl) url = String(info.externalUrl);
            if (typeof info.startDate === 'string' && info.startDate) {
              postedIso = parseIsoSafe(info.startDate, postedIso);
              precision = 'day';
            }
          }
        } catch {
          // Detail fetch is best-effort enrichment
        }
      }

      const isRemote =
        /remote/i.test(remoteType) ||
        REMOTE_HINT_RE.test(`${item.title} ${loc} ${desc.slice(0, 700)}`);
      const finalDesc = desc || `${item.title} at ${emp.name}. Location: ${loc || 'Unspecified'}.`;
      const id = stableId(emp.id, normTitle(item.title), isRemote ? 'remote' : loc);
      rows.push({
        id,
        title: item.title,
        company: emp.name,
        location: isRemote && !loc.toLowerCase().includes('remote') ? `Remote · ${loc || 'Global'}` : loc || (isRemote ? 'Remote' : 'Unspecified'),
        is_remote_flag: isRemote,
        description: finalDesc.slice(0, 4000),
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
        sources: [{ platform: 'workday', job_id: item.reqId, url, via: [`ats:${emp.id}`], posted_at: postedIso }],
        apply_url: url,
      });
    }

    return { rows, state: 'ok' };
  }

  private async fetchOracle(
    emp: EmployerRecord,
    quickMode = false
  ): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const rawHost = emp.ats?.host;
    const site = emp.ats?.site;
    if (!rawHost || !site) return { rows: [], state: 'no_adapter' };
    const baseHost = rawHost.startsWith('https://') ? rawHost.replace(/\/+$/, '') : `https://${rawHost.replace(/^http:\/\//i, '').replace(/\/+$/, '')}`;
    const terms = quickMode ? ['credit risk'] : ['credit risk', 'risk analytics'];

    const rows: RawJobInput[] = [];
    const seenIds = new Set<string>();
    const nowIso = new Date().toISOString();
    let okResponses = 0;
    let lastError: string | undefined;

    for (const term of terms) {
      const finderParts = [
        `siteNumber=${site}`,
        'limit=25',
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
        if (resp.status === 429) return { rows: [], state: 'throttled', error: lastError };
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
        const loc = String(req.PrimaryLocation || '');
        const workplace = String(req.WorkplaceType || req.WorkplaceTypeCode || '');
        const shortDesc = cleanHtmlText(String(req.ShortDescriptionStr || ''));
        const isRemote =
          /remote/i.test(workplace) ||
          REMOTE_HINT_RE.test(`${title} ${loc} ${shortDesc.slice(0, 500)}`);
        const postedIso = parseIsoSafe(req.PostedDate, nowIso);
        const url = `${baseHost}/hcmUI/CandidateExperience/en/sites/${encodeURIComponent(site)}/job/${encodeURIComponent(rid)}`;
        const finalDesc = shortDesc || `${title} at ${emp.name}. Location: ${loc || 'Unspecified'}.`;
        const id = stableId(emp.id, normTitle(title), isRemote ? 'remote' : loc);
        rows.push({
          id,
          title,
          company: emp.name,
          location: isRemote && !loc.toLowerCase().includes('remote') ? `Remote · ${loc || 'Global'}` : loc || (isRemote ? 'Remote' : 'Unspecified'),
          is_remote_flag: isRemote,
          description: finalDesc.slice(0, 4000),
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
          sources: [{ platform: 'oracle', job_id: rid, url, via: [`ats:${emp.id}`], posted_at: postedIso }],
          apply_url: url,
        });
      }
    }

    if (okResponses === 0) {
      return { rows: [], state: lastError ? 'error' : 'unexpected_response', error: lastError };
    }
    return { rows, state: 'ok' };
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
    const nowIso = new Date().toISOString();
    for (const job of data.jobs || []) {
      const title = String(job.title || '');
      const loc = String((job.location as { name?: string } | undefined)?.name || '');
      const content = cleanHtmlText(String(job.content || ''));
      if (!RELEVANT_TITLE_RE.test(title)) continue;
      const isRemote = REMOTE_HINT_RE.test(`${title} ${loc} ${content.slice(0, 600)}`);
      const postedIso = typeof job.first_published === 'string' ? job.first_published : typeof job.updated_at === 'string' ? job.updated_at : nowIso;
      const url = String(job.absolute_url || emp.careers_url);
      const id = stableId(emp.id, normTitle(title), isRemote ? 'remote' : loc);
      rows.push({
        id,
        title,
        company: emp.name,
        location: loc || (isRemote ? 'Remote' : 'Unspecified'),
        is_remote_flag: isRemote,
        description: content.slice(0, 4000),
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
    const nowIso = new Date().toISOString();
    for (const job of Array.isArray(items) ? items : []) {
      const title = String(job.text || '');
      if (!RELEVANT_TITLE_RE.test(title)) continue;
      const cats = (job.categories as { location?: string } | undefined) || {};
      const loc = String(cats.location || '');
      const workplace = String(job.workplaceType || '');
      const desc = cleanHtmlText(`${job.descriptionPlain || ''} ${job.additionalPlain || ''}`);
      const isRemote = workplace.toLowerCase() === 'remote' || REMOTE_HINT_RE.test(`${title} ${loc} ${desc.slice(0, 500)}`);
      const created = typeof job.createdAt === 'number' ? new Date(job.createdAt).toISOString() : nowIso;
      const url = String(job.hostedUrl || emp.careers_url);
      const id = stableId(emp.id, normTitle(title), isRemote ? 'remote' : loc);
      rows.push({
        id,
        title,
        company: emp.name,
        location: isRemote && !loc.toLowerCase().includes('remote') ? `Remote · ${loc || 'Global'}` : loc || 'Remote',
        is_remote_flag: isRemote,
        description: desc.slice(0, 4000),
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
        sources: [{ platform: 'lever', job_id: String(job.id || id), url, via: [`ats:${emp.id}`], posted_at: created }],
        apply_url: String(job.applyUrl || url),
      });
    }
    return { rows, state: 'ok' };
  }

  private async fetchSmartRecruiters(emp: EmployerRecord): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const company = emp.ats?.company;
    if (!company) return { rows: [], state: 'no_adapter' };
    const terms = ['credit risk', 'risk analytics'];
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

    const rows: RawJobInput[] = [];
    const nowIso = new Date().toISOString();
    for (let i = 0; i < pending.length; i += 1) {
      const job = pending[i];
      const title = String(job.name || '');
      const locObj = (job.location as { city?: string; country?: string; remote?: boolean } | undefined) || {};
      const place = [locObj.city, locObj.country].filter(Boolean).join(', ');
      let desc = '';

      if (i < 5 && job.id) {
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

      const isRemote = Boolean(locObj.remote) || REMOTE_HINT_RE.test(`${title} ${place} ${desc.slice(0, 600)}`);
      const postedIso = typeof job.releasedDate === 'string' ? job.releasedDate : nowIso;
      const url = `https://jobs.smartrecruiters.com/${company}/${job.id}`;
      const finalDesc = desc || `${title} at ${emp.name}. Location: ${place || 'Remote'}.`;
      const id = stableId(emp.id, normTitle(title), isRemote ? 'remote' : place);
      rows.push({
        id,
        title,
        company: emp.name,
        location: isRemote ? `Remote · ${place || 'Global'}` : place || 'Unspecified',
        is_remote_flag: isRemote,
        description: finalDesc.slice(0, 4000),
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
    const nowIso = new Date().toISOString();
    for (const job of data.jobs || []) {
      const title = String(job.title || '');
      if (!RELEVANT_TITLE_RE.test(title)) continue;
      const loc = String(job.location || '');
      const desc = cleanHtmlText(String(job.descriptionPlain || job.descriptionHtml || ''));
      const isRemote = Boolean(job.isRemote) || REMOTE_HINT_RE.test(`${title} ${loc} ${desc.slice(0, 500)}`);
      const postedIso = typeof job.publishedAt === 'string' ? job.publishedAt : nowIso;
      const url = String(job.jobUrl || job.applyUrl || emp.careers_url);
      const id = stableId(emp.id, normTitle(title), isRemote ? 'remote' : loc);
      rows.push({
        id,
        title,
        company: emp.name,
        location: isRemote ? `Remote · ${loc || 'Global'}` : loc || 'Unspecified',
        is_remote_flag: isRemote,
        description: desc.slice(0, 4000),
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
        sources: [{ platform: 'ashby', job_id: String(job.id || id), url, via: [`ats:${emp.id}`], posted_at: postedIso }],
        apply_url: String(job.applyUrl || url),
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
    return { rows: [], state: 'no_adapter' };
  }

  // =========================================================================
  // 7 ESTABLISHED NON-LINKEDIN REMOTE JOB PUBLISHING ADAPTERS
  // =========================================================================

  private async fetchRemotive(source: RemoteBoardSourceDef): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const queries = source.queries?.length ? source.queries : ['credit', 'risk', 'analytics'];
    const seen = new Set<string>();
    const rows: RawJobInput[] = [];
    const nowIso = new Date().toISOString();
    let ok = 0;
    let lastError: string | undefined;

    for (const q of queries) {
      try {
        const resp = await safeFetch(`${source.url}?search=${encodeURIComponent(q)}`, { timeoutMs: 10_000 });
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
          const title = String(job.title || '');
          const desc = cleanHtmlText(String(job.description || ''));
          if (!isRelevantRemoteBoardJob(title, desc)) continue;
          const company = String(job.company_name || 'Unknown');
          const loc = String(job.candidate_required_location || 'Remote · Global');
          const url = String(job.url || source.url);
          const postedIso = parseIsoSafe(job.publication_date, nowIso);
          const id = stableId(normCompany(company), normTitle(title), 'remote');
          rows.push({
            id,
            title,
            company,
            location: loc.toLowerCase().includes('remote') ? loc : `Remote · ${loc}`,
            is_remote_flag: true,
            description: desc.slice(0, 4000),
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
            sources: [{ platform: 'remotive', job_id: jid || id, url, via: ['board:remotive', q], posted_at: postedIso }],
            apply_url: url,
          });
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message.slice(0, 120) : 'Network error';
      }
    }
    return ok > 0 ? { rows, state: 'ok' } : { rows: [], state: 'error', error: lastError };
  }

  private async fetchJobicy(source: RemoteBoardSourceDef): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const tags = source.queries?.length ? source.queries : ['analytics', 'data', 'finance', 'risk'];
    const seen = new Set<string>();
    const rows: RawJobInput[] = [];
    const nowIso = new Date().toISOString();
    let ok = 0;
    let lastError: string | undefined;

    for (const tag of tags) {
      try {
        const resp = await safeFetch(`${source.url}?count=50&tag=${encodeURIComponent(tag)}`, { timeoutMs: 10_000 });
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
          const title = String(job.jobTitle || '');
          const desc = cleanHtmlText(String(job.jobDescription || job.jobExcerpt || ''));
          if (!isRelevantRemoteBoardJob(title, desc)) continue;
          const company = String(job.companyName || 'Unknown');
          const loc = String(job.jobGeo || 'Remote · Global');
          const url = String(job.url || source.url);
          const postedIso = parseIsoSafe(job.pubDate, nowIso);
          const id = stableId(normCompany(company), normTitle(title), 'remote');
          rows.push({
            id,
            title,
            company,
            location: loc.toLowerCase().includes('remote') ? loc : `Remote · ${loc}`,
            is_remote_flag: true,
            description: desc.slice(0, 4000),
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
            sources: [{ platform: 'jobicy', job_id: jid || id, url, via: ['board:jobicy', tag], posted_at: postedIso }],
            apply_url: url,
          });
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message.slice(0, 120) : 'Network error';
      }
    }
    return ok > 0 ? { rows, state: 'ok' } : { rows: [], state: 'error', error: lastError };
  }

  private async fetchHimalayas(source: RemoteBoardSourceDef): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const queries = source.queries?.length ? source.queries : ['credit risk', 'risk analytics'];
    const seen = new Set<string>();
    const rows: RawJobInput[] = [];
    const nowIso = new Date().toISOString();
    let ok = 0;
    let lastError: string | undefined;

    for (const q of queries) {
      try {
        const resp = await safeFetch(`${source.url}?q=${encodeURIComponent(q)}`, { timeoutMs: 10_000 });
        if (!resp.ok) {
          lastError = `HTTP ${resp.status}`;
          continue;
        }
        ok += 1;
        const data = (await resp.json()) as { jobs?: Array<Record<string, unknown>> };
        for (const job of data.jobs || []) {
          const guid = String(job.guid || job.applicationLink || '');
          if (guid && seen.has(guid)) continue;
          if (guid) seen.add(guid);
          const title = String(job.title || '');
          const desc = cleanHtmlText(String(job.description || job.excerpt || ''));
          if (!isRelevantRemoteBoardJob(title, desc)) continue;
          const company = String(job.companyName || 'Unknown');
          const locs = Array.isArray(job.locationRestrictions) ? job.locationRestrictions.map(String).filter(Boolean) : [];
          const loc = locs.length > 0 ? locs.join(', ') : 'Global';
          const url = String(job.applicationLink || job.guid || source.url);
          const postedIso = parseIsoSafe(job.pubDate, nowIso);
          const id = stableId(normCompany(company), normTitle(title), 'remote');
          rows.push({
            id,
            title,
            company,
            location: loc.toLowerCase().includes('remote') ? loc : `Remote · ${loc}`,
            is_remote_flag: true,
            description: desc.slice(0, 4000),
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
            sources: [{ platform: 'himalayas', job_id: guid || id, url, via: ['board:himalayas', q], posted_at: postedIso }],
            apply_url: url,
          });
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message.slice(0, 120) : 'Network error';
      }
    }
    return ok > 0 ? { rows, state: 'ok' } : { rows: [], state: 'error', error: lastError };
  }

  private async fetchWorkingNomads(source: RemoteBoardSourceDef): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const resp = await safeFetch(source.url, { timeoutMs: 12_000 });
    if (!resp.ok) return { rows: [], state: resp.status === 429 ? 'throttled' : `http_${resp.status}`, error: `HTTP ${resp.status}` };
    const items = (await resp.json()) as Array<Record<string, unknown>>;
    const rows: RawJobInput[] = [];
    const nowIso = new Date().toISOString();
    for (const job of Array.isArray(items) ? items : []) {
      const title = String(job.title || '');
      const desc = cleanHtmlText(String(job.description || ''));
      if (!isRelevantRemoteBoardJob(title, desc)) continue;
      const company = String(job.company_name || 'Unknown');
      const loc = String(job.location || 'Remote · Global');
      const url = String(job.url || source.url);
      const postedIso = parseIsoSafe(job.pub_date, nowIso);
      const id = stableId(normCompany(company), normTitle(title), 'remote');
      rows.push({
        id,
        title,
        company,
        location: loc.toLowerCase().includes('remote') ? loc : `Remote · ${loc}`,
        is_remote_flag: true,
        description: desc.slice(0, 4000),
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
    const resp = await safeFetch(source.url, { timeoutMs: 12_000 });
    if (!resp.ok) return { rows: [], state: resp.status === 429 ? 'throttled' : `http_${resp.status}`, error: `HTTP ${resp.status}` };
    const items = (await resp.json()) as Array<Record<string, unknown>>;
    const rows: RawJobInput[] = [];
    const nowIso = new Date().toISOString();
    // Index 0 is the legal metadata notice
    for (const job of Array.isArray(items) ? items.slice(1) : []) {
      const title = String(job.position || job.title || '');
      if (!title) continue;
      const tags = Array.isArray(job.tags) ? job.tags.map(String).join(' ') : '';
      const desc = cleanHtmlText(`${String(job.description || '')} ${tags}`);
      if (!isRelevantRemoteBoardJob(title, desc)) continue;
      const company = String(job.company || 'Unknown');
      const loc = String(job.location || 'Remote · Global');
      const url = String(job.apply_url || job.url || source.url);
      const postedIso = parseIsoSafe(job.date ?? job.epoch, nowIso);
      const id = stableId(normCompany(company), normTitle(title), 'remote');
      rows.push({
        id,
        title,
        company,
        location: loc.toLowerCase().includes('remote') ? loc : `Remote · ${loc}`,
        is_remote_flag: true,
        description: desc.slice(0, 4000),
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
        sources: [{ platform: 'remoteok', job_id: String(job.id || id), url, via: ['board:remoteok'], posted_at: postedIso }],
        apply_url: url,
      });
    }
    return { rows, state: 'ok' };
  }

  private async fetchWeWorkRemotely(source: RemoteBoardSourceDef): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const resp = await safeFetch(source.url, { timeoutMs: 12_000 });
    if (!resp.ok) return { rows: [], state: resp.status === 429 ? 'throttled' : `http_${resp.status}`, error: `HTTP ${resp.status}` };
    const xml = await resp.text();
    const $ = cheerio.load(xml, { xmlMode: true });
    const rows: RawJobInput[] = [];
    const nowIso = new Date().toISOString();

    $('item').each((_, el) => {
      const rawTitle = $(el).find('title').first().text().trim();
      const colonIdx = rawTitle.indexOf(':');
      const company = colonIdx > 0 ? rawTitle.slice(0, colonIdx).trim() : 'Remote Employer';
      const title = colonIdx > 0 ? rawTitle.slice(colonIdx + 1).trim() : rawTitle;
      if (!title) return;
      const desc = cleanHtmlText($(el).find('description').first().text());
      if (!isRelevantRemoteBoardJob(title, desc)) return;
      const region = $(el).find('region').first().text().trim() || 'Global';
      const link = $(el).find('link').first().text().trim() || source.url;
      const pubDate = $(el).find('pubDate').first().text().trim();
      const postedIso = parseIsoSafe(pubDate, nowIso);
      const id = stableId(normCompany(company), normTitle(title), 'remote');
      rows.push({
        id,
        title,
        company,
        location: region.toLowerCase().includes('remote') ? region : `Remote · ${region}`,
        is_remote_flag: true,
        description: desc.slice(0, 4000),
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

    return { rows, state: 'ok' };
  }

  private async fetchArbeitnow(source: RemoteBoardSourceDef): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const resp = await safeFetch(source.url, { timeoutMs: 12_000 });
    if (!resp.ok) return { rows: [], state: resp.status === 429 ? 'throttled' : `http_${resp.status}`, error: `HTTP ${resp.status}` };
    const data = (await resp.json()) as { data?: Array<Record<string, unknown>> };
    const rows: RawJobInput[] = [];
    const nowIso = new Date().toISOString();
    for (const job of data.data || []) {
      if (job.remote !== true) continue;
      const title = String(job.title || '');
      const desc = cleanHtmlText(String(job.description || ''));
      if (!isRelevantRemoteBoardJob(title, desc)) continue;
      const company = String(job.company_name || 'Unknown');
      const loc = String(job.location || 'Remote · Europe / Global');
      const url = String(job.url || source.url);
      const postedIso = parseIsoSafe(job.created_at, nowIso);
      const id = stableId(normCompany(company), normTitle(title), 'remote');
      rows.push({
        id,
        title,
        company,
        location: loc.toLowerCase().includes('remote') ? loc : `Remote · ${loc}`,
        is_remote_flag: true,
        description: desc.slice(0, 4000),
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
        sources: [{ platform: 'arbeitnow', job_id: String(job.slug || id), url, via: ['board:arbeitnow'], posted_at: postedIso }],
        apply_url: url,
      });
    }
    return { rows, state: 'ok' };
  }

  private async fetchRemoteBoard(source: RemoteBoardSourceDef): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    switch (source.kind) {
      case 'remotive':
        return this.fetchRemotive(source);
      case 'jobicy':
        return this.fetchJobicy(source);
      case 'himalayas':
        return this.fetchHimalayas(source);
      case 'workingnomads':
        return this.fetchWorkingNomads(source);
      case 'remoteok':
        return this.fetchRemoteOk(source);
      case 'weworkremotely':
        return this.fetchWeWorkRemotely(source);
      case 'arbeitnow':
        return this.fetchArbeitnow(source);
    }
  }

  // =========================================================================
  // LINKEDIN PUBLIC GUEST SEARCH (STRICT REMOTE FILTER f_WT=2)
  // =========================================================================

  private async fetchLinkedinRemoteQuery(
    keywords: string,
    location: string,
    queryId: string,
    hours = 30
  ): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const params = new URLSearchParams({
      keywords,
      location,
      f_WT: '2',
      f_TPR: `r${Math.round(hours * 3600)}`,
      sortBy: 'DD',
      start: '0',
    });
    const url = `https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?${params.toString()}`;
    const resp = await safeFetch(url, { timeoutMs: 8500 });
    if (resp.status === 429) return { rows: [], state: 'throttled', error: 'HTTP 429 LinkedIn rate limit' };
    if (!resp.ok) return { rows: [], state: `http_${resp.status}`, error: `HTTP ${resp.status}` };
    const html = await resp.text();
    const low = html.slice(0, 5000).toLowerCase();
    if (low.includes('authwall') || low.includes('captcha') || low.includes('checkpoint')) {
      return { rows: [], state: 'blocked', error: 'LinkedIn login wall / challenge' };
    }

    const $ = cheerio.load(html);
    const rows: RawJobInput[] = [];
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    $('[data-entity-urn]').each((_, el) => {
      const urn = $(el).attr('data-entity-urn') || '';
      const m = urn.match(/jobPosting:(\d+)/);
      if (!m) return;
      const jobId = m[1];
      const title = $(el).find('.base-search-card__title').text().trim();
      const company = $(el).find('.base-search-card__subtitle').text().trim();
      const loc = $(el).find('.job-search-card__location').text().trim();
      const postedText = $(el).find('time').text().trim();
      const postedDate = $(el).find('time').attr('datetime') || '';
      if (!title || !RELEVANT_TITLE_RE.test(title)) return;

      const rel = parseRelativeBounds(postedText);
      const postedIso = rel
        ? new Date(nowMs - ((rel.low + rel.high) / 2) * 3_600_000).toISOString()
        : postedDate
          ? new Date(postedDate).toISOString()
          : nowIso;
      const id = stableId(normCompany(company), normTitle(title), 'remote');
      rows.push({
        id,
        title,
        company,
        location: loc ? (loc.toLowerCase().includes('remote') ? loc : `Remote · ${loc}`) : 'Remote',
        is_remote_flag: true,
        description: `${title} at ${company} (${loc || 'Remote'}). Discovered via LinkedIn Remote (f_WT=2) query ${queryId}.`,
        excerpt: `${title} at ${company} (${loc || 'Remote'}).`,
        desc_chars: 90,
        posted_at: postedIso,
        precision: rel?.precision ?? 'day',
        posted_source: 'linkedin',
        posted_text: postedText || 'Recent',
        first_seen: nowIso,
        last_seen: nowIso,
        in_latest_scan: true,
        platforms: ['linkedin'],
        ats_only: false,
        new_to_source: true,
        sources: [
          {
            platform: 'linkedin',
            job_id: jobId,
            url: `https://www.linkedin.com/jobs/view/${jobId}`,
            posted_text: postedText,
            posted_at: postedIso,
            via: [queryId],
            window_hours: hours,
          },
        ],
        apply_url: `https://www.linkedin.com/jobs/view/${jobId}`,
      });
    });

    return { rows, state: 'ok' };
  }

  // =========================================================================
  // 3-BATCH CONCURRENT SCAN EXECUTION & MERGE
  // =========================================================================

  async runBatchScan(
    batch: 1 | 2 | 3,
    totalBatches = 3,
    mode: 'quick' | 'ats' | 'full' = 'full',
    trigger = 'schedule_12h'
  ): Promise<BatchScanOutput> {
    const startedMs = Date.now();
    const startedIso = new Date(startedMs).toISOString();
    const config = this.getConfig();
    const quickMode = mode === 'quick';

    const batchEmployers = config.employers.filter((e, idx) => (e.batch ?? ((idx % totalBatches) + 1)) === batch);
    const batchSkillQueries = config.search.linkedin.skill_queries.filter(
      (_, idx) => (idx % totalBatches) + 1 === batch
    );
    const batchRemoteBoards = (config.search.remote_boards || []).filter((b) => b.batch === batch);
    const batchAtsEmployers = batchEmployers.filter((e) => Boolean(e.ats));
    const batchCompanyLiTargets = batchEmployers
      .filter((e) => !e.ats && e.remote_friendly)
      .slice(0, mode === 'full' ? 25 : 0);

    const observations: RawJobInput[] = [];
    const queryRecords: QueryStatusRecord[] = [];
    const atsMap: Record<string, AtsStatusRecord> = {};
    const remoteBoardsMap: Record<string, RemoteBoardStatusRecord> = {};

    let liOk = 0;
    let liAttempted = 0;

    // 1. LinkedIn Remote Vertical/Skill & Non-ATS Company Queries
    if (mode !== 'ats') {
      const skillToRun = quickMode ? batchSkillQueries.slice(0, 3) : batchSkillQueries;
      for (const sq of skillToRun) {
        liAttempted += 1;
        try {
          const res = await this.fetchLinkedinRemoteQuery(sq.keywords, sq.location, sq.id, 30);
          if (res.state === 'ok') liOk += 1;
          observations.push(...res.rows);
          queryRecords.push({
            id: sq.id,
            kind: 'skill',
            label: sq.label,
            vertical: sq.vertical,
            set: sq.set,
            keywords: sq.keywords,
            location: sq.location,
            window_hours: 30,
            state: res.state,
            returned: res.rows.length,
            pages: 1,
            capped: false,
            remote_filter: true,
          });
        } catch {
          queryRecords.push({
            id: sq.id,
            kind: 'skill',
            label: sq.label,
            vertical: sq.vertical,
            set: sq.set,
            keywords: sq.keywords,
            location: sq.location,
            window_hours: 30,
            state: 'network_error',
            returned: 0,
            pages: 1,
            capped: false,
            remote_filter: true,
          });
        }
        await new Promise((r) => setTimeout(r, 450));
      }

      // Company LinkedIn queries with polite 429/blocked circuit-breaker
      let consecutiveBlocked = 0;
      for (const emp of batchCompanyLiTargets) {
        if (consecutiveBlocked >= 4) {
          queryRecords.push({
            id: `C${String(emp.n).padStart(3, '0')}`,
            kind: 'company',
            label: emp.name,
            employer_id: emp.id,
            keywords: emp.linkedin_keywords || `"${emp.query}" AND "credit risk"`,
            location: 'Worldwide',
            mode: 'keyword',
            window_hours: 30,
            state: 'skipped_rate_limit',
            returned: 0,
            pages: 0,
            capped: false,
            remote_filter: true,
          });
          continue;
        }
        liAttempted += 1;
        const kw = emp.linkedin_keywords || `"${emp.query}" AND ("credit risk analytics" OR "credit risk")`;
        try {
          const res = await this.fetchLinkedinRemoteQuery(kw, 'Worldwide', `C${String(emp.n).padStart(3, '0')}`, 30);
          if (res.state === 'ok') {
            liOk += 1;
            consecutiveBlocked = 0;
          } else if (res.state === 'throttled' || res.state === 'blocked') {
            consecutiveBlocked += 1;
          }
          observations.push(...res.rows);
          queryRecords.push({
            id: `C${String(emp.n).padStart(3, '0')}`,
            kind: 'company',
            label: emp.name,
            employer_id: emp.id,
            keywords: kw,
            location: 'Worldwide',
            mode: 'keyword',
            window_hours: 30,
            state: res.state,
            returned: res.rows.length,
            pages: 1,
            capped: false,
            remote_filter: true,
          });
        } catch {
          queryRecords.push({
            id: `C${String(emp.n).padStart(3, '0')}`,
            kind: 'company',
            label: emp.name,
            employer_id: emp.id,
            keywords: kw,
            location: 'Worldwide',
            mode: 'keyword',
            window_hours: 30,
            state: 'network_error',
            returned: 0,
            pages: 1,
            capped: false,
            remote_filter: true,
          });
        }
        await new Promise((r) => setTimeout(r, 500));
      }
    }

    // 2. Established Non-LinkedIn Remote Job Publishing Boards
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
        remote_matched: item.res.rows.length,
        seconds: item.sec,
        error: item.res.error,
      };
    }

    // 3. Batch Live ATS Feeds (all 6 vendors, bounded concurrency = 6)
    let atsOk = 0;
    const atsTargets = quickMode ? batchAtsEmployers.slice(0, 15) : batchAtsEmployers;
    const atsResults = await runWithConcurrency(atsTargets, 6, async (emp) => {
      const t0 = Date.now();
      try {
        const res = await this.fetchAtsForEmployer(emp, quickMode);
        return { emp, res, sec: Number(((Date.now() - t0) / 1000).toFixed(1)) };
      } catch (err) {
        return {
          emp,
          res: { rows: [], state: 'error', error: err instanceof Error ? err.message.slice(0, 120) : 'Fetch error' },
          sec: Number(((Date.now() - t0) / 1000).toFixed(1)),
        };
      }
    });

    for (const item of atsResults) {
      if (item.res.state === 'ok') atsOk += 1;
      observations.push(...item.res.rows);
      const remoteMatched = item.res.rows.filter((r) => r.is_remote_flag).length;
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
      `[Batch ${batch}/${totalBatches} · ${trigger}] employers=${batchEmployers.length} ats=${atsOk}/${atsTargets.length} boards=${boardsOk}/${batchRemoteBoards.length} li=${liOk}/${liAttempted} obs=${observations.length} duration=${batchSummary.duration_seconds}s`
    );

    return {
      batch: batchSummary,
      observations,
      queries: queryRecords,
      ats: atsMap,
      remote_boards: remoteBoardsMap,
    };
  }

  private mergeObservationsIntoArchive(newObservations: RawJobInput[]): number {
    const nowIso = new Date().toISOString();
    let mergedNew = 0;
    for (const obs of newObservations) {
      const existing = this.store.jobs[obs.id];
      if (!existing) {
        this.store.jobs[obs.id] = obs;
        mergedNew += 1;
      } else {
        existing.last_seen = nowIso;
        existing.in_latest_scan = true;
        if ((obs.description?.length ?? 0) > (existing.description?.length ?? 0)) {
          existing.description = obs.description;
          existing.excerpt = obs.excerpt;
          existing.desc_chars = obs.desc_chars;
        }
        for (const p of obs.platforms) {
          if (!existing.platforms.includes(p)) existing.platforms.push(p);
        }
        for (const s of obs.sources) {
          if (!existing.sources.some((ex) => ex.platform === s.platform && ex.url === s.url)) {
            existing.sources.push(s);
          }
        }
      }
    }
    return mergedNew;
  }

  private pruneArchiveIfOversized(scoredJobs: ScoredJobRecord[], retainDays: number): void {
    const MAX_ARCHIVE = 900;
    if (Object.keys(this.store.jobs).length <= MAX_ARCHIVE) return;
    const cutoffMs = Date.now() - retainDays * 86_400_000;
    const candidates = scoredJobs
      .filter((j) => Boolean(j.excluded))
      .sort((a, b) => Date.parse(a.last_seen || a.first_seen) - Date.parse(b.last_seen || b.first_seen));

    for (const j of candidates) {
      if (Object.keys(this.store.jobs).length <= MAX_ARCHIVE) break;
      const seenMs = Date.parse(j.last_seen || j.first_seen);
      if (Number.isNaN(seenMs) || seenMs < cutoffMs) {
        delete this.store.jobs[j.id];
      }
    }
    // If still oversized, trim oldest excluded regardless of retainDays
    if (Object.keys(this.store.jobs).length > MAX_ARCHIVE) {
      for (const j of candidates) {
        if (Object.keys(this.store.jobs).length <= MAX_ARCHIVE) break;
        delete this.store.jobs[j.id];
      }
    }
  }

  mergeBatchResults(
    batchOutputs: BatchScanOutput[],
    mode: 'quick' | 'ats' | 'full' = 'full',
    trigger = 'schedule_12h'
  ) {
    const config = this.getConfig();
    const scorer = new RemoteCreditRiskScorer(config.scoring, config.employers, config.verticals);

    const sortedBatches = [...batchOutputs].sort((a, b) => a.batch.batch - b.batch.batch);
    const allObservations = sortedBatches.flatMap((b) => b.observations);
    const mergedNew = this.mergeObservationsIntoArchive(allObservations);

    const queryRecords: QueryStatusRecord[] = [...this.store.status.queries];
    const atsMap: Record<string, AtsStatusRecord> = { ...this.store.status.ats };
    const remoteBoardsMap: Record<string, RemoteBoardStatusRecord> = {
      ...(this.store.status.remote_boards || {}),
    };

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
    const allBoardsOk = Object.values(remoteBoardsMap).filter((b) => b.state === 'ok').length;
    const allBoardsTotal = Object.keys(remoteBoardsMap).length;
    const totalDuration = Math.max(1, Math.round((finishedMs - startedMs) / 1000));

    const phases: PhaseRecord[] = [
      {
        id: 1,
        name: 'LinkedIn Remote Vertical & Company Queries (f_WT=2 · 3 batches)',
        state: allLiOk === queryRecords.length ? 'ok' : allLiOk > 0 ? 'partial' : 'failed',
        started: startedIso,
        seconds: Math.max(...sortedBatches.map((b) => b.batch.duration_seconds), 0),
        queries: queryRecords.length,
        completed: allLiOk,
        attempted: queryRecords.length,
        window_hours: 30,
      },
      {
        id: 2,
        name: 'Established Remote Job Boards (Remotive, Jobicy, Himalayas, WWR, RemoteOK, etc.)',
        state: allBoardsOk === allBoardsTotal ? 'ok' : allBoardsOk > 0 ? 'partial' : 'failed',
        started: startedIso,
        portals: allBoardsTotal,
        responded: allBoardsOk,
      },
      {
        id: 3,
        name: 'Naukri Remote Canary Probe (wfhType=2)',
        state: 'manual',
        seconds: 0.4,
        reason: 'Bot protection requires interactive browser; remote links ready in Launcher',
      },
      {
        id: 4,
        name: 'Public Career-Portal (ATS) Remote Feeds (6 vendors · 3 batches)',
        state: allAtsOk === allAtsTotal ? 'ok' : allAtsOk > 0 ? 'partial' : 'failed',
        started: startedIso,
        portals: allAtsTotal,
        responded: allAtsOk,
      },
      {
        id: 5,
        name: 'Deduplication, JD Tool Parsing & Vertical Tagging',
        state: 'ok',
        seconds: 0.5,
        unique_roles: Object.keys(this.store.jobs).length,
        note: `${mergedNew} new roles merged from ${allObservations.length} observations across ${sortedBatches.length} batches`,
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
        trigger: `${trigger}_${mode}_3batch`,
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
      trigger: `${trigger}_${mode}_3batch`,
      auto_schedule_enabled: this.store.auto_schedule_enabled,
      next_auto_run: this.store.auto_schedule_enabled ? nextScheduledRunUtc(new Date(finishedMs)).toISOString() : null,
      phases,
      sources: {
        ...this.store.status.sources,
        linkedin: {
          ...this.store.status.sources.linkedin,
          queries: queryRecords.length,
          ok: allLiOk,
          state: allLiOk === queryRecords.length ? 'ok' : allLiOk > 0 ? 'partial' : 'failed',
        },
        ats: {
          configured: allAtsTotal,
          ok: allAtsOk,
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
        `Exhaustive 3-batch scan across ${config.employers.length} target employers (${allAtsTotal} live ATS feeds across 6 vendors), ${allBoardsTotal} established non-LinkedIn remote job publishing APIs, and LinkedIn Remote (f_WT=2). Any throttled or blocked source is reported honestly as a gap.`,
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
  async runLiveScan(mode: 'quick' | 'ats' | 'full' = 'quick', trigger = 'manual') {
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

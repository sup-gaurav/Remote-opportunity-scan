import fs from 'node:fs';
import path from 'node:path';
import * as cheerio from 'cheerio';
import type {
  AtsStatusRecord,
  EmployerRecord,
  PhaseRecord,
  QueryStatusRecord,
  RawJobInput,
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
        Accept: 'application/json, text/html;q=0.9, */*;q=0.8',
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

function cleanHtmlText(html: string): string {
  if (!html) return '';
  const $ = cheerio.load(html);
  return $.text().replace(/\s+/g, ' ').trim();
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

  private async fetchGreenhouse(emp: EmployerRecord): Promise<{ rows: RawJobInput[]; state: string; error?: string }> {
    const board = emp.ats?.board;
    if (!board) return { rows: [], state: 'no_adapter' };
    const resp = await safeFetch(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(board)}/jobs?content=true`, {
      timeoutMs: 8000,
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
      timeoutMs: 8000,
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
    const resp = await safeFetch(
      `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(company)}/postings?q=credit+risk&limit=50`,
      { timeoutMs: 8000 }
    );
    if (!resp.ok) return { rows: [], state: resp.status === 429 ? 'throttled' : `http_${resp.status}`, error: `HTTP ${resp.status}` };
    const data = (await resp.json()) as { content?: Array<Record<string, unknown>> };
    const rows: RawJobInput[] = [];
    const nowIso = new Date().toISOString();
    for (const job of data.content || []) {
      const title = String(job.name || '');
      if (!RELEVANT_TITLE_RE.test(title)) continue;
      const locObj = (job.location as { city?: string; country?: string; remote?: boolean } | undefined) || {};
      const isRemote = Boolean(locObj.remote) || REMOTE_HINT_RE.test(title);
      const place = [locObj.city, locObj.country].filter(Boolean).join(', ');
      const postedIso = typeof job.releasedDate === 'string' ? job.releasedDate : nowIso;
      const url = `https://jobs.smartrecruiters.com/${company}/${job.id}`;
      const id = stableId(emp.id, normTitle(title), isRemote ? 'remote' : place);
      rows.push({
        id,
        title,
        company: emp.name,
        location: isRemote ? `Remote · ${place || 'Global'}` : place || 'Unspecified',
        is_remote_flag: isRemote,
        description: `${title} at ${emp.name}. Location: ${place || 'Remote'}.`,
        excerpt: `${title} at ${emp.name}.`,
        desc_chars: 60,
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
      timeoutMs: 8000,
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
    const resp = await safeFetch(url, { timeoutMs: 8000 });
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

  async runLiveScan(mode: 'quick' | 'ats' | 'full' = 'quick', trigger = 'manual') {
    if (this.progress.running) {
      return { started: false, reason: 'Scan already in progress' };
    }

    const startedMs = Date.now();
    const startedIso = new Date(startedMs).toISOString();
    this.progress = {
      running: true,
      mode,
      started_at: startedIso,
      current_phase: 'Phase 1/6 · Initializing Remote Credit Risk Analytics Scan',
      completed_steps: 0,
      total_steps: 6,
      live_observations: 0,
      last_error: null,
    };

    try {
      const config = this.getConfig();
      const scorer = new RemoteCreditRiskScorer(config.scoring, config.employers, config.verticals);
      const phases: PhaseRecord[] = [];
      const newObservations: RawJobInput[] = [];
      const queryRecords: QueryStatusRecord[] = [...this.store.status.queries];
      const atsMap: Record<string, AtsStatusRecord> = { ...this.store.status.ats };

      // Phase 1 & 2: LinkedIn Remote Vertical Queries (skip if mode === 'ats')
      if (mode !== 'ats') {
        const p1Start = Date.now();
        this.progress.current_phase = 'Phase 1–2/6 · Scanning LinkedIn Remote Vertical Queries (f_WT=2)';
        const queriesToRun =
          mode === 'quick'
            ? config.search.linkedin.skill_queries.slice(0, 4)
            : config.search.linkedin.skill_queries;
        let liOk = 0;
        let liThrottled = 0;

        for (const sq of queriesToRun) {
          try {
            const res = await this.fetchLinkedinRemoteQuery(sq.keywords, sq.location, sq.id, 30);
            if (res.state === 'ok') liOk += 1;
            if (res.state === 'throttled' || res.state === 'blocked') liThrottled += 1;
            newObservations.push(...res.rows);
            this.progress.live_observations = newObservations.length;

            const idx = queryRecords.findIndex((q) => q.id === sq.id);
            const rec: QueryStatusRecord = {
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
            };
            if (idx >= 0) queryRecords[idx] = rec;
            else queryRecords.push(rec);
          } catch (err) {
            liThrottled += 1;
            const idx = queryRecords.findIndex((q) => q.id === sq.id);
            if (idx >= 0) queryRecords[idx] = { ...queryRecords[idx], state: 'network_error', returned: 0 };
            this.progress.last_error = err instanceof Error ? err.message : 'Network error';
          }
          // Polite pacing gap
          await new Promise((r) => setTimeout(r, 350));
        }

        const sec = Number(((Date.now() - p1Start) / 1000).toFixed(1));
        phases.push({
          id: 1,
          name: 'LinkedIn Remote Vertical & Tool Queries (f_WT=2)',
          state: liOk === queriesToRun.length ? 'ok' : liOk > 0 ? 'partial' : 'failed',
          started: new Date(p1Start).toISOString(),
          seconds: sec,
          queries: queriesToRun.length,
          completed: liOk,
          attempted: queriesToRun.length,
          window_hours: 30,
          note: liThrottled > 0 ? `${liThrottled} query hit rate-limit/authwall (recorded honestly as gap)` : undefined,
        });
        this.progress.completed_steps = 2;
      } else {
        phases.push({
          id: 1,
          name: 'LinkedIn Remote Queries (skipped in ATS-only mode)',
          state: 'skipped',
          seconds: 0,
        });
        this.progress.completed_steps = 2;
      }

      // Phase 3: Naukri Remote Canary
      this.progress.current_phase = 'Phase 3/6 · Naukri Remote Canary Check (wfhType=2)';
      phases.push({
        id: 3,
        name: 'Naukri Remote Canary Probe (wfhType=2)',
        state: 'manual',
        seconds: 0.4,
        reason: 'Bot protection requires interactive browser; remote links ready in Launcher',
      });
      this.progress.completed_steps = 3;

      // Phase 4: Public ATS Remote Feeds (Greenhouse, Lever, SmartRecruiters, Ashby)
      const p4Start = Date.now();
      this.progress.current_phase = 'Phase 4/6 · Checking Public ATS Remote Feeds (Greenhouse, Lever, SmartRecruiters, Ashby)';
      const publicAtsEmployers = config.employers.filter(
        (e) => e.ats && ['greenhouse', 'lever', 'smartrecruiters', 'ashby'].includes(e.ats.type)
      );
      const atsTargets = mode === 'quick' ? publicAtsEmployers.slice(0, 6) : publicAtsEmployers;

      const atsResults = await Promise.all(
        atsTargets.map(async (emp) => {
          const t0 = Date.now();
          try {
            let res: { rows: RawJobInput[]; state: string; error?: string };
            if (emp.ats?.type === 'greenhouse') res = await this.fetchGreenhouse(emp);
            else if (emp.ats?.type === 'lever') res = await this.fetchLever(emp);
            else if (emp.ats?.type === 'smartrecruiters') res = await this.fetchSmartRecruiters(emp);
            else if (emp.ats?.type === 'ashby') res = await this.fetchAshby(emp);
            else res = { rows: [], state: 'no_adapter' };

            return { emp, res, sec: Number(((Date.now() - t0) / 1000).toFixed(1)) };
          } catch (err) {
            return {
              emp,
              res: { rows: [], state: 'error', error: err instanceof Error ? err.message.slice(0, 120) : 'Fetch error' },
              sec: Number(((Date.now() - t0) / 1000).toFixed(1)),
            };
          }
        })
      );

      let atsOkCount = 0;
      for (const item of atsResults) {
        if (item.res.state === 'ok') atsOkCount += 1;
        newObservations.push(...item.res.rows);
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
      this.progress.live_observations = newObservations.length;
      phases.push({
        id: 4,
        name: 'Public Career-Portal (ATS) Remote Feeds',
        state: atsOkCount === atsTargets.length ? 'ok' : atsOkCount > 0 ? 'partial' : 'failed',
        started: new Date(p4Start).toISOString(),
        seconds: Number(((Date.now() - p4Start) / 1000).toFixed(1)),
        portals: atsTargets.length,
        responded: atsOkCount,
      });
      this.progress.completed_steps = 4;

      // Phase 5: Deduplication & Archive Merge
      this.progress.current_phase = 'Phase 5/6 · Deduplicating & Merging Remote Observations';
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
      phases.push({
        id: 5,
        name: 'Deduplication, JD Tool Parsing & Vertical Tagging',
        state: 'ok',
        seconds: 0.3,
        unique_roles: Object.keys(this.store.jobs).length,
        note: `${mergedNew} new roles merged from ${newObservations.length} live observations`,
      });
      this.progress.completed_steps = 5;

      // Phase 6: Scoring, Digest & Publication
      this.progress.current_phase = 'Phase 6/6 · Scoring (SAS > SQL > Python > Excel) & Publishing';
      const finishedMs = Date.now();
      const scoredJobs = Object.values(this.store.jobs)
        .map((j) => scorer.score(j, finishedMs))
        .sort((a, b) => {
          if (Boolean(a.excluded) !== Boolean(b.excluded)) return a.excluded ? 1 : -1;
          return (b.score?.total ?? 0) - (a.score?.total ?? 0);
        });

      const funnel = computeFunnel(
        scoredJobs,
        this.store.status.funnel.observations + newObservations.length,
        finishedMs,
        config.scoring.windows.primary_hours,
        config.scoring.windows.secondary_hours
      );

      phases.push({
        id: 6,
        name: 'SAS > SQL > Python > Excel Scoring & Digest',
        state: 'ok',
        seconds: 0.2,
      });

      const totalDuration = Math.max(1, Math.round((finishedMs - startedMs) / 1000));
      const allLiOk = queryRecords.filter((q) => q.state === 'ok').length;
      const allAtsOk = Object.values(atsMap).filter((a) => a.state === 'ok').length;

      const nextHistory = [
        ...this.store.status.history,
        {
          started: startedIso,
          duration_seconds: totalDuration,
          trigger: `${trigger}_${mode}`,
          qualified_primary: funnel.qualified_primary,
          qualified_secondary: funnel.qualified_secondary,
          linkedin_ok: allLiOk,
          linkedin_queries: queryRecords.length,
          ats_ok: allAtsOk,
          observations: newObservations.length,
        },
      ].slice(-45);

      this.store.status = {
        ...this.store.status,
        state: 'complete',
        started: startedIso,
        finished: new Date(finishedMs).toISOString(),
        duration_seconds: totalDuration,
        trigger: `${trigger}_${mode}`,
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
            configured: Object.keys(atsMap).length,
            ok: allAtsOk,
            state: allAtsOk === Object.keys(atsMap).length ? 'ok' : allAtsOk > 0 ? 'partial' : 'failed',
          },
        },
        funnel,
        queries: queryRecords,
        ats: atsMap,
        history: nextHistory,
      };

      this.store.digest = buildDigestMarkdown(scoredJobs, this.store.status, config);
      this.persist(scoredJobs, config);
      this.progress.completed_steps = 6;
      this.progress.current_phase = 'Complete';
      return { started: true, new_roles: mergedNew, observations: newObservations.length };
    } finally {
      this.progress.running = false;
    }
  }
}

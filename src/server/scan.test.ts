/** Scanner behaviour against a stubbed network, in a temporary folder so repo data is untouched. */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { AtsStatusRecord, EmployerRecord, RawJobInput, ScoredJobRecord, SkillQueryDef } from '../scanner/types';
import { detailPriority, findIndiaFacet, selectWorkdayTenants, withAttemptHistory } from './workdayPlan';
import { applyOpenChecks, selectOpenChecks } from './openCheck';
import { orderCreditFirst, scanLinkedinBatch } from './linkedinScanner';
import { EMPLOYERS } from '../scanner/config';

const HOUR = 3_600_000;
const iso = (hoursAgo: number) => new Date(Date.now() - hoursAgo * HOUR).toISOString();
const realFetch = globalThis.fetch;
const realSetTimeout = globalThis.setTimeout;
type Handler = (url: URL, body: string) => Response | null;
let handler: Handler = () => null;
let requests: Array<{ url: URL; body: string }> = [];
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });

before(() => {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = typeof init?.body === 'string' ? init.body : '';
    requests.push({ url, body });
    return handler(url, body) ?? new Response('', { status: 404 });
  }) as typeof fetch;
  // Pacing delays are irrelevant here; abort timers are cleared before they could fire.
  globalThis.setTimeout = ((fn: () => void, ms?: number) =>
    realSetTimeout(fn, (ms ?? 0) > 5000 ? ms : 0)) as unknown as typeof setTimeout;
});
beforeEach(() => {
  requests = [];
});
after(() => {
  globalThis.fetch = realFetch;
  globalThis.setTimeout = realSetTimeout;
});

const job = (over: Partial<RawJobInput>): RawJobInput => ({
  id: 'j1',
  title: 'Credit Risk Manager',
  company: 'Acme Bank',
  location: 'Remote · India',
  is_remote_flag: true,
  description:
    'Fully remote role. Own credit policy, scorecards, IFRS 9 and delinquency tracking with SAS and SQL. 8+ years experience in retail lending.',
  posted_at: iso(24 * 20),
  first_seen: iso(24 * 20),
  last_seen: iso(24 * 2),
  platforms: ['linkedin'],
  sources: [{ platform: 'linkedin', job_id: '4000000001', url: 'https://www.linkedin.com/jobs/view/4000000001', via: ['V1-01'] }],
  apply_url: 'https://www.linkedin.com/jobs/view/4000000001',
  ...over,
});

describe('Workday rotation', () => {
  const ids = EMPLOYERS.filter((e) => e.ats?.type === 'workday').map((e) => e.id);
  const blocked = (over: Partial<AtsStatusRecord> = {}): AtsStatusRecord => ({ name: '', type: 'workday', state: 'throttled', ...over });

  it('reaches most tenants within six runs and all within ten, even when 3 in 4 are blocked', () => {
    let status: Record<string, AtsStatusRecord> = {};
    const seen = new Set<string>();
    for (let run = 0; run < 10; run += 1) {
      const picked = selectWorkdayTenants(EMPLOYERS, status);
      assert.equal(new Set(picked.map((e) => e.id)).size, picked.length);
      assert.ok(picked.length <= 20 + 5, `run ${run} took ${picked.length}`);
      if (run === 0) assert.ok(picked.every((e) => ['A', 'B', 'C', 'F', 'G'].includes(e.category)), 'credit employers first');
      const at = new Date(Date.UTC(2026, 11, 27) + run * 6 * HOUR).toISOString();
      for (const e of picked) {
        seen.add(e.id);
        status = { ...status, [e.id]: withAttemptHistory(blocked({ state: ids.indexOf(e.id) % 4 === 0 ? 'ok' : 'throttled' }), status[e.id], at) };
      }
      if (run === 5) assert.ok(seen.size >= ids.length * 0.7, `only ${seen.size} of ${ids.length} reached in 6 runs`);
    }
    assert.equal(seen.size, ids.length);
  });

  it('puts a newly blocked tenant first, then stops retrying it out of turn', () => {
    const at = '2026-12-27T06:00:00.000Z';
    const ok = Object.fromEntries(ids.map((id) => [id, blocked({ state: 'ok', ok_streak: 1, last_attempt_at: at })]));
    const target = ids[ids.length - 1];
    const once = { ...ok, [target]: blocked({ blocked_streak: 1, last_attempt_at: at }) };
    assert.equal(selectWorkdayTenants(EMPLOYERS, once)[0].id, target);
    const often = { ...ok, [target]: blocked({ blocked_streak: 5, last_attempt_at: at }) };
    assert.notEqual(selectWorkdayTenants(EMPLOYERS, often)[0].id, target);
  });

  it('scans tenants with a run of successes every time', () => {
    const status = { [ids[70]]: blocked({ state: 'ok', ok_streak: 3, last_attempt_at: '2026-12-27T06:00:00.000Z' }) };
    assert.ok(selectWorkdayTenants(EMPLOYERS, status).some((e) => e.id === ids[70]));
  });
});

describe('India filter and JD reading order', () => {
  it('prefers the country value, falls back to Indian offices, and ignores non-location facets', () => {
    const country = findIndiaFacet([
      { facetParameter: 'jobFamily', values: [{ descriptor: 'India', id: 'wrong', count: 99 }] },
      { facetParameter: 'locationMainGroup', values: [
        { facetParameter: 'locationCountry', values: [{ descriptor: 'India', id: 'IN1', count: 42 }] },
        { facetParameter: 'locations', values: [{ descriptor: 'Mumbai Office', id: 'M', count: 5 }] },
      ] },
    ]);
    assert.deepEqual(country.facet, { applied: { locationCountry: ['IN1'] }, count: 42 });
    const offices = findIndiaFacet([
      { facetParameter: 'locations', values: [{ descriptor: 'Pune', id: 'P', count: 3 }, { descriptor: 'Bengaluru - RMZ', id: 'B', count: 4 }, { descriptor: 'Indianapolis', id: 'X', count: 8 }] },
    ]);
    assert.deepEqual(offices.facet, { applied: { locations: ['P', 'B'] }, count: 7 });
    assert.deepEqual(findIndiaFacet([{ facetParameter: 'locations', values: [{ descriptor: 'Boston', id: 'X' }] }]), { facet: null, hasLocationFacets: true });
  });

  it('reads India credit roles first and known hybrid roles last', () => {
    const order = [
      { title: 'Data Analyst', loc: 'New York' },
      { title: 'Credit Risk Manager', loc: 'Mumbai', remoteType: 'Hybrid' },
      { title: 'Data Engineer', loc: 'Remote, India' },
      { title: 'Credit Risk Manager', loc: '2 Locations', india: true, remoteType: 'Remote' },
    ].sort((a, b) => detailPriority(b) - detailPriority(a));
    assert.deepEqual(order.map((o) => o.loc), ['2 Locations', 'Remote, India', 'New York', 'Mumbai']);
  });
});

describe('Still-open checks', () => {
  const scored = (id: string, over: Partial<ScoredJobRecord> = {}) =>
    ({ ...job({ id }), lane: 'credit', score: { total: 70 }, excluded: null, ...over }) as ScoredJobRecord;

  it('covers each shortlisted role once across batches, credit first', () => {
    const jobs = [scored('d', { lane: 'data' }), scored('a'), scored('b', { excluded: 'unverified_open' }), scored('x', { excluded: 'non_remote' }), scored('y', { closed: true })];
    const all = [1, 2].flatMap((b) => selectOpenChecks(jobs, b, 2).map((j) => j.id));
    assert.deepEqual([...all].sort(), ['a', 'b', 'd']);
    assert.equal(selectOpenChecks(jobs, 1, 1).at(-1)!.id, 'd');
  });

  it('closes unlisted roles, keeps relisted ones, and follows merged ids', () => {
    const jobs = {
      gone: job({ id: 'gone', in_latest_scan: false }),
      live: job({ id: 'live', in_latest_scan: true }),
      kept: job({ id: 'kept', in_latest_scan: false, alt_ids: ['old'] }),
    };
    const at = iso(0);
    const res = applyOpenChecks(jobs, [
      { id: 'gone', state: 'closed', checked_at: at },
      { id: 'live', state: 'closed', checked_at: at },
      { id: 'old', state: 'open', checked_at: at },
      { id: 'missing', state: 'closed', checked_at: at },
    ]);
    assert.deepEqual(res, { closed: 1, confirmed: 1 });
    assert.equal(jobs.gone.closed, true);
    assert.notEqual(jobs.live.closed, true);
    assert.equal(jobs.kept.verified_open_at, at);
  });
});

describe('LinkedIn batch', () => {
  const sq = (id: string, vertical: SkillQueryDef['vertical'], keywords: string): SkillQueryDef => ({
    id, vertical, set: 's', label: id, keywords, location: 'India', remote_filter: true, tool_focus: [],
  });
  const card = (id: number, title: string) =>
    `<li><div data-entity-urn="urn:li:jobPosting:${id}"><h3 class="base-search-card__title">${title}</h3><h4 class="base-search-card__subtitle">Acme</h4><span class="job-search-card__location">India (Remote)</span><time datetime="${iso(24 * 20).slice(0, 10)}">2 weeks ago</time></div></li>`;

  it('runs credit first with a 45-day window and resumes a cut-short query where it stopped', async () => {
    const creditStarts: number[] = [];
    let blockedOnce = 0;
    handler = (url) => {
      if (url.pathname.includes('/jobPosting/')) {
        return new Response('<div class="show-more-less-html__markup">Fully remote role. Credit risk scorecards with SAS and SQL.</div>');
      }
      const start = Number(url.searchParams.get('start'));
      if (!url.searchParams.get('keywords')!.includes('credit')) return new Response(start === 0 ? card(900, 'Senior Data Engineer') : '');
      creditStarts.push(start);
      if (start === 10 && blockedOnce < 2) {
        blockedOnce += 1; // First try and its immediate retry
        return new Response('', { status: 429 });
      }
      return new Response(start < 20 ? Array.from({ length: 10 }, (_, i) => card(100 + start + i, `Credit Risk Manager ${start + i}`)).join('') : '');
    };
    const res = await scanLinkedinBatch({
      skillQueries: [sq('V7-01', 'data_engineering', '"data engineer" remote'), sq('V1-01', 'retail_consumer', '"credit risk" remote')],
      mode: 'full',
    });
    const searches = requests.filter((r) => r.url.pathname.includes('seeMoreJobPostings'));
    assert.match(searches[0].url.searchParams.get('keywords')!, /credit/);
    assert.equal(searches[0].url.searchParams.get('f_TPR'), `r${1080 * 3600}`);
    const dataSearch = searches.find((r) => r.url.searchParams.get('keywords')!.includes('data engineer'))!;
    assert.equal(dataSearch.url.searchParams.get('f_TPR'), `r${168 * 3600}`);
    assert.deepEqual(creditStarts, [0, 10, 10, 10, 20], 'must not refetch page 0');
    const q = res.queries.find((x) => x.id === 'V1-01')!;
    assert.deepEqual([q.state, q.returned, q.resumed], ['ok', 20, true]);
    assert.equal(res.rows.filter((r) => /Credit Risk Manager/.test(r.title)).length, 20, '20-day-old credit roles are kept');
    assert.equal(res.rows.some((r) => r.title === 'Senior Data Engineer'), false, '20-day-old data role is dropped');
    assert.equal(res.queries.some((x) => x.kind === 'company'), false);
  });

  it('orders title-by-city queries ahead of other credit and data queries', () => {
    const ids = orderCreditFirst([sq('V7-01', 'data_engineering', ''), sq('V1-01', 'retail_consumer', ''), sq('CR-ANL-MUM', 'retail_consumer', '')]).map((q) => q.id);
    assert.deepEqual(ids, ['CR-ANL-MUM', 'V1-01', 'V7-01']);
  });
});

describe('Workday, Oracle and merge through ScannerRepository', () => {
  const cwd = process.cwd();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-test-'));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let repo: any;

  before(async () => {
    process.chdir(tmp);
    const { ScannerRepository } = await import('./liveScanner');
    repo = new ScannerRepository();
  });
  after(() => {
    process.chdir(cwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const wdEmp = { ...EMPLOYERS.find((e) => e.ats?.type === 'workday')!, ats: { type: 'workday', host: 'acme.wd5.myworkdayjobs.com', site: 'Careers' } } as EmployerRecord;
  const posting = (n: number, title: string, over = {}) => ({ title, externalPath: `/job/Mumbai/${n}_R${n}`, locationsText: '2 Locations', postedOn: 'Posted 12 Days Ago', bulletFields: [`R${n}`], ...over });

  it('Workday: applies the tenant India filter and reads India credit JDs, not hybrid ones', async () => {
    handler = (url, body) => {
      if (url.pathname.endsWith('/jobs')) {
        const req = JSON.parse(body);
        if (req.appliedFacets.locationCountry) {
          return json({ total: 4, jobPostings: [
            posting(1, 'Credit Risk Manager', { remoteType: 'Remote' }),
            posting(2, 'Credit Policy Lead', { remoteType: 'Hybrid' }),
            posting(3, 'Senior Data Engineer', { remoteType: 'Remote' }),
            posting(4, 'Credit Strategy Lead', { remoteType: 'Remote', postedOn: 'Posted 30+ Days Ago' }),
          ] });
        }
        return json({ total: 0, jobPostings: [], facets: [{ facetParameter: 'locationCountry', values: [{ descriptor: 'India', id: 'IN', count: 4 }] }] });
      }
      if (url.pathname.includes('/job/')) {
        const old = url.pathname.endsWith('_R4');
        return json({ jobPostingInfo: { jobDescription: '<p>Lead credit risk scorecards with SAS.</p>', startDate: iso(old ? 24 * 90 : 24 * 12).slice(0, 10) } });
      }
      return new Response('');
    };
    const res = await repo.fetchWorkday(wdEmp);
    assert.equal(res.state, 'ok');
    const byTitle = Object.fromEntries(res.rows.map((r: RawJobInput) => [r.title, r]));
    assert.match(byTitle['Credit Risk Manager'].location, /India/);
    assert.equal(byTitle['Credit Risk Manager'].is_remote_flag, true);
    assert.match(byTitle['Credit Risk Manager'].description, /scorecards with SAS/);
    assert.equal(byTitle['Credit Policy Lead'].is_remote_flag, false);
    assert.equal(byTitle['Senior Data Engineer'], undefined, '12-day-old data role is too old');
    assert.equal(byTitle['Credit Strategy Lead'], undefined, '"30+ days" resolved to 90 days by the JD');
    assert.equal(requests.some((r) => r.url.pathname.endsWith('/job/Mumbai/2_R2')), false, 'hybrid JD must not be read');
  });

  it('Workday: stops at the first rate limit and keeps what it already has', async () => {
    let searches = 0;
    handler = (url) => {
      if (!url.pathname.endsWith('/jobs')) return new Response('');
      searches += 1;
      return searches === 1
        ? json({ total: 1, jobPostings: [], facets: [{ facetParameter: 'locations', values: [{ descriptor: 'Pune', id: 'P', count: 400 }] }] })
        : searches === 2
          ? json({ total: 60, jobPostings: Array.from({ length: 20 }, (_, i) => posting(i, `Credit Risk Lead ${i}`)) })
          : new Response('', { status: 429 });
    };
    const res = await repo.fetchWorkday(wdEmp);
    assert.equal(res.state, 'partial');
    assert.equal(res.rows.length, 20);
    assert.equal(searches, 5, 'one blocked page with two retries, then nothing more');

    handler = (url) => (url.pathname.endsWith('/jobs') ? new Response('', { status: 429 }) : new Response(''));
    assert.equal((await repo.fetchWorkday(wdEmp)).state, 'throttled');
  });

  it('Oracle: replaces the one-line summary with the full JD', async () => {
    const emp = { ...wdEmp, ats: { type: 'oracle', host: 'https://acme.fa.oraclecloud.com', site: 'CX_1' } } as EmployerRecord;
    handler = (url) => {
      if (url.pathname.endsWith('recruitingCEJobRequisitions')) {
        return json({ items: [{ requisitionList: [{ Id: '77', Title: 'Credit Risk Manager', PrimaryLocation: 'Mumbai, India', ShortDescriptionStr: 'Join us.', PostedDate: iso(24 * 10) }] }] });
      }
      return json({ items: [{ ExternalDescriptionStr: '<p>This is a fully remote role leading IFRS 9 models in SAS.</p>', WorkplaceType: 'Remote' }] });
    };
    const res = await repo.fetchOracle(emp);
    assert.equal(res.rows.length, 1);
    assert.match(res.rows[0].description, /IFRS 9 models in SAS/);
    assert.equal(res.rows[0].is_remote_flag, true);
  });

  it('full run: 16 batches share 20 Workday tenants, every query once, and the still-open checks', async () => {
    repo.store.status.ats = {};
    repo.store.jobs = { j1: job({}) };
    handler = (url) => (url.pathname.includes('/jobPosting/') ? new Response('', { status: 404 }) : new Response('', { status: 200 }));
    const outs = [];
    for (let b = 1; b <= 16; b += 1) outs.push(await repo.runBatchScan(b, 16, 'full', 'test'));
    const workday = outs.flatMap((o) => Object.entries(o.ats as Record<string, AtsStatusRecord>).filter(([, a]) => a.type === 'workday').map(([id]) => id));
    assert.equal(workday.length, 20);
    assert.equal(new Set(workday).size, 20);
    const queries = outs.flatMap((o) => o.queries);
    assert.equal(queries.length, repo.getConfig().search.linkedin.skill_queries.length);
    assert.ok(outs.every((o) => o.queries[0].id.startsWith('CR-')), 'each batch starts with a credit title query');
    assert.deepEqual(outs.flatMap((o) => o.open_checks).map((c) => [c.id, c.state]), [['j1', 'closed']]);
  });

  it('merge: resets scan flags, applies closures, keeps old credit roles and carries rotated tenants', () => {
    const src = (n: number) => ({ apply_url: `https://www.linkedin.com/jobs/view/40000000${n}`, sources: [{ platform: 'linkedin', job_id: `40000000${n}`, url: `https://www.linkedin.com/jobs/view/40000000${n}`, via: ['V1-01'] }] });
    const [seen, unseen, closed, oldData] = [
      job({ id: 'seen', title: 'Credit Risk Manager', ...src(11) }),
      job({ id: 'unseen', title: 'Credit Policy Manager', ...src(12) }),
      job({ id: 'closed', title: 'Credit Strategy Manager', ...src(13) }),
      job({ id: 'oldData', title: 'Senior Data Engineer', ...src(14) }),
    ].map((j) => ({ ...j, in_latest_scan: true }));
    repo.store.jobs = Object.fromEntries([seen, unseen, closed, oldData].map((j) => [j.id, j]));
    const [a, b] = EMPLOYERS.filter((e) => e.ats?.type === 'workday');
    repo.store.status.ats = {
      [a.id]: { name: a.name, type: 'workday', state: 'throttled' },
      [b.id]: { name: b.name, type: 'workday', state: 'throttled' },
    };
    const batch = (n: number, over = {}) => ({
      batch: { batch: n, total_batches: 3, state: 'ok', started: iso(1), finished: iso(0), duration_seconds: 60 },
      observations: [], queries: [], ats: {}, remote_boards: {}, ...over,
    });
    repo.mergeBatchResults([
      batch(1, { observations: [{ ...seen, last_seen: iso(0) }], ats: { [a.id]: { name: a.name, type: 'workday', state: 'ok' } } }),
      batch(2, { open_checks: [{ id: 'closed', state: 'closed', checked_at: iso(0) }, { id: 'unseen', state: 'open', checked_at: iso(0) }] }),
      batch(3),
    ]);
    const jobs = repo.store.jobs as Record<string, RawJobInput>;
    assert.equal(jobs.seen.in_latest_scan, true);
    assert.equal(jobs.unseen.in_latest_scan, false);
    assert.ok(jobs.unseen.verified_open_at);
    assert.equal(jobs.closed.closed, true);
    assert.equal(jobs.oldData, undefined, '20-day-old data role is purged');
    const { ats, funnel } = repo.store.status;
    assert.deepEqual([ats[a.id].scanned_this_run, ats[a.id].ok_streak], [true, 1]);
    assert.deepEqual([ats[b.id].scanned_this_run, ats[b.id].blocked_streak], [false, 1]);
    assert.equal(funnel.qualified_credit, 2);
  });
});

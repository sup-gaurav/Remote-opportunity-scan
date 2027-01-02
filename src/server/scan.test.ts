/** Scanner behaviour against a stubbed network, in a temporary folder so repo data is untouched. */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { AtsStatusRecord, EmployerRecord, RawJobInput, ScoredJobRecord, SkillQueryDef } from '../scanner/types';
import { portalCoverage, stampLastAnswered } from '../scanner/portalCoverage';
import { detailPriority, findIndiaFacet, mergeTries, needsSecondTry } from './workdayPlan';
import { applyOpenChecks, selectOpenChecks } from './openCheck';
import { orderCreditFirst, scanLinkedinBatch } from './linkedinScanner';
import { DEFAULT_SCORING_CONFIG, EMPLOYERS, VERTICALS } from '../scanner/config';
import { RemoteCreditRiskScorer } from '../scanner/scoring';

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

describe('portal coverage', () => {
  it('counts part answers and remembers the last answer across scans', () => {
    const rec = (state: string, last_answered?: string) => ({ name: 'x', type: 'workday', state, ...(last_answered ? { last_answered } : {}) });
    const t = (h: number) => new Date(Date.UTC(2026, 11, 28, 12) - h * 3_600_000).toISOString();
    const stamped = stampLastAnswered(
      { a: rec('ok'), b: rec('partial'), c: rec('throttled'), d: rec('throttled'), e: rec('error'), f: rec('throttled') },
      { c: rec('partial'), d: rec('throttled', t(30)), e: rec('throttled', t(20)) },
      t(6),
      t(0)
    );
    assert.deepEqual(Object.values(stamped).map((r) => r.last_answered), [t(0), t(0), t(6), t(30), t(20), null]);
    assert.deepEqual(portalCoverage(stamped, Date.parse(t(0))), { answered: 2, partial: 1, answered24h: 4 });
  });
});

describe('Workday second try', () => {
  it('retries anything but a full answer, and keeps rows from both tries', () => {
    assert.deepEqual(['ok', 'no_adapter', 'throttled', 'partial', 'error'].filter(needsSecondTry), ['throttled', 'partial', 'error']);
    const [a, b] = [job({ id: 'a' }), job({ id: 'b' })];
    const blocked = { rows: [], state: 'throttled', error: 'HTTP 429' };
    const partial = { rows: [a], state: 'partial', error: 'HTTP 429' };
    const ok = { rows: [a, b], state: 'ok' };
    assert.deepEqual(mergeTries(blocked, ok), ok);
    assert.deepEqual(mergeTries(partial, ok), ok);
    assert.deepEqual(mergeTries(partial, blocked), partial);
    assert.deepEqual(mergeTries(blocked, blocked), blocked);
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

  it('checks roles to verify last, and a loaded JD settles their remote status', () => {
    const jobs = [scored('v', { excluded: 'verify_remote' }), scored('d', { lane: 'data' }), scored('c')];
    assert.deepEqual(selectOpenChecks(jobs, 1, 1).map((j) => j.id), ['c', 'd', 'v']);
    const scorer = new RemoteCreditRiskScorer(DEFAULT_SCORING_CONFIG, EMPLOYERS, VERTICALS);
    const settle = (description: string, location = 'Mumbai, India') => {
      const store = { v: job({ id: 'v', location, is_remote_flag: false, remote_hint: 'remote_search', description: 'Credit Risk Manager at Acme Bank (Mumbai).', last_seen: iso(0) }) };
      const before = scorer.score(store.v);
      assert.deepEqual([before.excluded, before.verify_reason], ['verify_remote', 'jd_not_loaded']);
      applyOpenChecks(store, [{ id: 'v', state: 'open', checked_at: iso(0), description }]);
      return scorer.score(store.v).excluded;
    };
    const jd = 'Own credit policy, scorecards, IFRS 9 and delinquency tracking with SAS and SQL for retail lending. 8+ years experience.';
    assert.equal(settle(`This is a fully remote role. ${jd}`), null);
    assert.equal(settle(`Hybrid role in Mumbai. ${jd}`), 'non_remote');
    const silent = jd + ' The team covers cards and personal loans.';
    assert.equal(settle(silent), 'non_remote', 'a city and no mention of remote is an office role');
    assert.equal(settle(silent, 'India'), 'verify_remote');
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

  it('asks again for credit JDs that failed to load, and saves unproven credit roles for checking', async () => {
    const reads = new Map<string, number>();
    const jd: Record<string, string> = {
      1: 'Fully remote role. Own credit scorecards in SAS.',
      3: 'Own retail credit policy and scorecards for a lender in Mumbai.',
      4: 'Hybrid role, 3 days a week in office. Own credit policy.',
      5: 'Own collections strategy and roll rates for an unsecured lender.',
      6: 'Lead dashboards for the sales team.',
    };
    handler = (url) => {
      const id = url.pathname.match(/\/jobPosting\/(\d+)/)?.[1];
      if (id) {
        reads.set(id, (reads.get(id) || 0) + 1);
        // 1 loads on the third request; 2 never loads.
        if (id === '2' || (id === '1' && reads.get(id)! < 3)) return new Response('', { status: 429 });
        return new Response(`<div class="show-more-less-html__markup">${jd[id]}</div>`);
      }
      if (url.searchParams.get('start') !== '0') return new Response('');
      const city = (n: number, title: string) => card(n, title).replace('India (Remote)', 'Mumbai, India').replace('2 weeks ago', '2 days ago');
      return new Response([city(1, 'Credit Risk Manager'), city(2, 'Credit Policy Lead'), city(3, 'Credit Strategy Manager'), city(4, 'Lending Risk Lead'), city(5, 'Collections Strategy Lead').replace('Mumbai, India', 'India'), city(6, 'Senior Data Analyst')].join(''));
    };
    const res = await scanLinkedinBatch({ skillQueries: [sq('V1-01', 'retail_consumer', '"credit risk" remote')], mode: 'full' });
    const hint = Object.fromEntries(res.rows.map((r) => [r.title, r.remote_hint]));
    assert.deepEqual(hint, { 'Credit Risk Manager': undefined, 'Credit Policy Lead': 'remote_search', 'Collections Strategy Lead': 'remote_search' });
    assert.deepEqual([res.retried, res.recovered, res.toVerify, res.detailsFailed], [2, 1, 2, 1]);
    assert.deepEqual(res.dropped, { closed: 0, hybrid: 1, geo: 0, noRemote: 2 });
  });

  it('keeps going back to cut-short searches, and says why one stayed unfinished', async () => {
    const tries = new Map<number, number>();
    handler = (url) => {
      if (url.pathname.includes('/jobPosting/')) return new Response('<div class="show-more-less-html__markup">Fully remote credit risk role.</div>');
      const start = Number(url.searchParams.get('start'));
      const n = (tries.get(start) || 0) + 1;
      tries.set(start, n);
      const never = url.searchParams.get('keywords')!.includes('IFRS');
      if (never) return new Response('', { status: 429 });
      // Page 2 loads on the fifth request and page 3 on the third, so one catch-up round is not enough.
      if ((start === 10 && n < 5) || (start === 20 && n < 3)) return new Response('', { status: 429 });
      return new Response(start < 30 ? Array.from({ length: 10 }, (_, i) => card(300 + start + i, `Credit Risk Manager ${start + i}`)).join('') : '');
    };
    const res = await scanLinkedinBatch({
      skillQueries: [sq('V1-01', 'retail_consumer', '"credit risk" remote'), sq('V3-01', 'regulatory_ifrs9', '"IFRS 9" remote')],
      mode: 'full',
    });
    const [done, stuck] = ['V1-01', 'V3-01'].map((id) => res.queries.find((q) => q.id === id)!);
    assert.deepEqual([done.state, done.returned, done.cut_by], ['ok', 30, undefined]);
    assert.deepEqual([stuck.state, stuck.cut_by], ['throttled', 'rate limit']);
    assert.deepEqual([res.cutShort, res.unfinished, res.ok], [2, 1, 1]);
  });

  it('pauses after a run of refused JDs instead of giving up on the rest', async () => {
    let jdRequests = 0;
    handler = (url) => {
      if (url.pathname.includes('/jobPosting/')) {
        jdRequests += 1;
        // Long enough to refuse more than six postings in a row.
        if (jdRequests <= 16) return new Response('', { status: 429 });
        return new Response('<div class="show-more-less-html__markup">Fully remote data engineering role.</div>');
      }
      const page = Array.from({ length: 30 }, (_, i) => card(500 + i, `Senior Data Engineer ${i}`).replace('2 weeks ago', '2 days ago'));
      return new Response(url.searchParams.get('start') === '0' ? page.join('') : '');
    };
    const res = await scanLinkedinBatch({ skillQueries: [sq('V7-01', 'data_engineering', '"data engineer" remote')], mode: 'full' });
    assert.deepEqual([res.detailsRead, res.detailsFailed, res.rows.length], [30, 0, 30]);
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

  it('Workday: uses the first answer for credit roles, and a blocked search does not end the tenant', async () => {
    const facets = [{ facetParameter: 'locations', values: [{ descriptor: 'Pune', id: 'P', count: 400 }] }];
    const asked: string[] = [];
    let answered = 0;
    handler = (url, body) => {
      if (!url.pathname.endsWith('/jobs')) return new Response('');
      const req = JSON.parse(body);
      asked.push(`${req.searchText}|${Object.keys(req.appliedFacets).length ? 'India' : 'all'}`);
      if (asked.length === 1) return json({ total: 900, facets, jobPostings: [posting(1, 'Credit Risk Lead'), posting(2, 'Credit Policy Lead')] });
      // The India credit search is blocked; the India list after it answers.
      if (req.searchText === '' && answered++ === 0) return json({ total: 400, jobPostings: [posting(1, 'Credit Risk Lead'), posting(3, 'Lending Strategy Lead')] });
      return new Response('', { status: 429 });
    };
    const res = await repo.fetchWorkday(wdEmp);
    assert.equal(asked[0], 'credit risk|all');
    assert.equal(res.state, 'partial');
    assert.deepEqual(res.rows.map((r: RawJobInput) => r.title).sort(), ['Credit Policy Lead', 'Credit Risk Lead', 'Lending Strategy Lead']);
    assert.match(res.rows.find((r: RawJobInput) => r.title === 'Credit Risk Lead').location, /India/, 'the India filter proves an earlier row');
    assert.equal(asked.length, 1 + 3 + 1 + 3 + 3, 'three blocked searches of three requests each, then nothing more');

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

  it('Oracle: an office label from the employer beats a job board that says remote', async () => {
    const emp = { ...EMPLOYERS.find((e) => e.id === 'mashreq')! } as EmployerRecord;
    const label = (text: string) => {
      handler = (url) =>
        url.pathname.endsWith('recruitingCEJobRequisitions')
          ? json({ items: [{ requisitionList: [{ Id: '88', Title: 'Credit Risk Manager', PrimaryLocation: `Bengaluru, Karnataka, India${text}`, PostedDate: iso(24 * 3) }] }] })
          : json({ items: [{ ExternalDescriptionStr: '<p>Own credit policy, scorecards, IFRS 9 and delinquency tracking with SAS and SQL for retail lending. 8+ years experience.</p>' }] });
    };
    const board = job({ id: 'board', company: 'Mashreq', location: 'Remote · India', platforms: ['himalayas'], apply_url: 'https://himalayas.app/companies/mashreq/jobs/credit-risk-manager', sources: [{ platform: 'himalayas', job_id: 'h1', url: 'https://himalayas.app/companies/mashreq/jobs/credit-risk-manager', via: ['b'] }], description: 'Own credit policy, scorecards, IFRS 9 and delinquency with SAS and SQL.', last_seen: iso(0) });
    const scorer = new RemoteCreditRiskScorer(DEFAULT_SCORING_CONFIG, EMPLOYERS, VERTICALS);
    const verdict = async (text: string) => {
      label(text);
      const { rows } = await repo.fetchOracle(emp);
      assert.equal(rows[0].location, 'Bengaluru, Karnataka, India');
      repo.store.jobs = { board: { ...board, sources: [...board.sources], platforms: [...board.platforms] } };
      repo.mergeObservationsIntoArchive(rows, new Set());
      const all = Object.values(repo.store.jobs) as RawJobInput[];
      assert.equal(all.length, 1);
      const s = scorer.score(all[0]);
      return [s.excluded, s.verify_reason];
    };
    assert.deepEqual(await verdict(' (Fulltime office (FTO))'), ['verify_remote', 'employer_says_office']);
    assert.deepEqual(await verdict(''), [null, undefined]);
  });

  it('full run: all Workday employers are tried, blocked ones twice, and every query runs once', async () => {
    repo.store.status.ats = {};
    repo.store.jobs = { j1: job({}) };
    // One employer answers only on the second try, one never does, the rest answer straight away.
    // JPMorgan (Oracle) fails its first round of searches and must also get a second try.
    let jpmSearches = 0;
    const wd = EMPLOYERS.filter((e) => e.ats?.type === 'workday');
    const hostOf = (e: EmployerRecord) => e.ats!.host!.replace(/^https?:\/\//, '');
    const searches = new Map<string, number>();
    handler = (url) => {
      if (url.host === 'jpmc.fa.oraclecloud.com') {
        jpmSearches += 1;
        return jpmSearches <= 11 ? new Response('', { status: 302 }) : json({ items: [{ requisitionList: [] }] });
      }
      if (url.pathname.includes('/jobPosting/')) return new Response('', { status: 404 });
      if (!url.pathname.startsWith('/wday/cxs/') || !url.pathname.endsWith('/jobs')) return new Response('');
      const n = (searches.get(url.host) || 0) + 1;
      searches.set(url.host, n);
      const blocked = url.host === hostOf(wd[1]) || (url.host === hostOf(wd[0]) && n <= 3);
      return blocked
        ? new Response('', { status: 429, headers: { 'cf-mitigated': 'challenge' } })
        : json({ total: 0, jobPostings: [] });
    };
    const outs = [];
    for (let b = 1; b <= 16; b += 1) outs.push(await repo.runBatchScan(b, 16, 'full', 'test'));
    const workday = outs.flatMap((o) => Object.entries(o.ats as Record<string, AtsStatusRecord>).filter(([, a]) => a.type === 'workday').map(([id]) => id));
    assert.deepEqual([...workday].sort(), wd.map((e) => e.id).sort());
    const ats: Record<string, AtsStatusRecord> = Object.assign({}, ...outs.map((o) => o.ats));
    assert.deepEqual([ats[wd[0].id].state, ats[wd[0].id].retried], ['ok', true]);
    assert.deepEqual([ats[wd[1].id].state, ats[wd[1].id].retried], ['throttled', true]);
    assert.deepEqual([ats[wd[2].id].state, ats[wd[2].id].retried], ['ok', undefined]);
    assert.equal(ats[wd[1].id].error, 'refused by bot check');
    assert.deepEqual([ats['jpmorgan-chase'].state, ats['jpmorgan-chase'].retried], ['ok', true]);
    assert.equal(searches.get(hostOf(wd[1])), 6, 'two tries of three requests, then it is left alone');
    repo.mergeBatchResults(outs);
    const phase = repo.store.status.phases.find((x: { id: number }) => x.id === 4);
    assert.match(phase.note, new RegExp(`Workday: ${wd.length - 1} of ${wd.length} answered, 0 of them only in part`));
    assert.equal(phase.responded, repo.store.status.sources.ats.answered);
    assert.equal(repo.store.status.ats[wd[1].id].last_answered, null);
    assert.equal(repo.store.status.ats[wd[0].id].last_answered, repo.store.status.finished);
    const queries = outs.flatMap((o) => o.queries);
    assert.equal(queries.length, repo.getConfig().search.linkedin.skill_queries.length);
    assert.ok(outs.every((o) => o.queries[0].id.startsWith('CR-')), 'each batch starts with a credit title query');
    assert.deepEqual(outs.flatMap((o) => o.open_checks).map((c) => [c.id, c.state]), [['j1', 'closed']]);
  });

  it('merge: resets scan flags, applies closures and keeps old credit roles', () => {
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
    assert.deepEqual(Object.keys(ats), [a.id], 'only this run is reported');
    assert.equal(funnel.qualified_credit, 2);
  });

  it('LinkedIn: parses JSON-LD TELECOMMUTE and reuses archive-cached JDs without refetching', async () => {
    const detailHits: string[] = [];
    const cardHtml = (id: string, title: string, loc: string) =>
      `<li><div data-entity-urn="urn:li:jobPosting:${id}"><h3 class="base-search-card__title">${title}</h3><h4 class="base-search-card__subtitle">Acme</h4><span class="job-search-card__location">${loc}</span><time datetime="${iso(24).slice(0, 10)}">1 day ago</time></div></li>`;
    handler = (url) => {
      const id = url.pathname.match(/\/jobPosting\/(\d+)/)?.[1];
      if (id) {
        detailHits.push(id);
        return new Response(
          `<script type="application/ld+json">${JSON.stringify({
            '@type': 'JobPosting',
            jobLocationType: 'TELECOMMUTE',
            applicantLocationRequirements: [{ name: 'India' }],
            description: 'Own retail credit risk policy, IFRS 9 ECL, and scorecards using SAS and SQL.',
          })}</script>`
        );
      }
      if (url.searchParams.get('start') !== '0') return new Response('');
      return new Response(
        cardHtml('7001', 'Credit Risk Manager', 'India') +
        cardHtml('7002', 'Credit Policy Lead', 'India')
      );
    };
    const cachedDesc = 'Fully remote role in India. '.repeat(25) + 'Own credit scorecards and IFRS 9 using SAS and SQL.';
    const res = await scanLinkedinBatch({
      skillQueries: [{ id: 'CR-LD', vertical: 'retail_consumer', set: 's', label: 'ld', keywords: '"credit risk" remote', location: 'India', remote_filter: true, tool_focus: [] }],
      mode: 'full',
      cachedDetails: new Map([['7002', { description: cachedDesc }]]),
    });
    assert.deepEqual(detailHits, ['7001'], 'cached jobId 7002 must not be refetched');
    assert.equal(res.detailsCached, 1);
    const j1 = res.rows.find((r) => r.sources[0].job_id === '7001');
    assert.ok(j1 && j1.is_remote_flag === true, 'JSON-LD TELECOMMUTE must confirm remote');
  });

  it('scoring: honors has_full_jd=false so short RSS snippets receive title_only scaling', () => {
    const scorer = new RemoteCreditRiskScorer(DEFAULT_SCORING_CONFIG, EMPLOYERS, VERTICALS);
    const snippet = 'A'.repeat(250) + ' remote role working on analytics and reporting.';
    const shortRes = scorer.score(job({ title: 'Senior Analytics Manager', description: snippet, has_full_jd: false }));
    const fullRes = scorer.score(job({ title: 'Senior Analytics Manager', description: snippet, has_full_jd: true }));
    assert.equal(shortRes.score?.title_only, true);
    assert.equal(fullRes.score?.title_only, false);
  });

  it('Eightfold PCSX/v2 & Workable Direct: accept remote, reject hybrid, and keep direct apply URLs', async () => {
    handler = (url) => {
      if (url.hostname === 'citi.eightfold.ai' && url.pathname === '/api/pcsx/search') {
        return json({
          data: {
            positions: [
              { id: '101', name: 'Credit Risk Manager', locations: ['India'], postedTs: Math.floor((Date.now() - 86_400_000) / 1000), workLocationOption: 'remote', positionUrl: '/careers/job/101' },
              { id: '102', name: 'Credit Risk VP', locations: ['Mumbai, India'], postedTs: Math.floor((Date.now() - 86_400_000) / 1000), workLocationOption: 'hybrid', positionUrl: '/careers/job/102' },
            ],
          },
        });
      }
      if (url.hostname === 'citi.eightfold.ai' && url.pathname === '/api/pcsx/position_details') {
        return json({ data: { jobDescription: 'Fully remote India credit risk role using SAS and SQL.', workLocationOption: 'remote' } });
      }
      if (url.hostname === 'hsbc.eightfold.ai' && url.pathname === '/api/apply/v2/jobs') {
        return json({
          positions: [
            { id: '201', name: 'Lead Credit Risk Analyst', location: 'India', t_update: Math.floor((Date.now() - 86_400_000) / 1000), work_location_option: 'remote', canonicalPositionUrl: '/careers?pid=201&domain=hsbc.com', job_description: 'Remote role in India building IFRS 9 models with SAS and Python.' },
          ],
        });
      }
      if (url.hostname === 'apply.workable.com' && url.pathname.includes('/api/v3/accounts/fairmoney/jobs')) {
        return json({
          results: [
            { shortcode: 'ABC123', title: 'Credit Risk Lead', remote: true, location: { city: 'Bengaluru', country: 'India' }, published: iso(24) },
          ],
          nextPage: null,
        });
      }
      if (url.hostname === 'apply.workable.com' && url.pathname.includes('/api/v2/accounts/fairmoney/jobs/ABC123')) {
        return json({ description: 'Fully remote credit risk lead using SAS, SQL, and Python.', remote: true });
      }
      return null;
    };

    const pcsx = await repo.fetchEightfold({ id: 'citi', name: 'Citi', ats: { type: 'eightfold', host: 'citi.eightfold.ai', domain: 'citi.com', api_mode: 'pcsx' } });
    assert.equal(pcsx.state, 'ok');
    assert.equal(pcsx.rows.find((r: RawJobInput) => r.apply_url?.endsWith('/101'))?.is_remote_flag, true);
    assert.equal(pcsx.rows.find((r: RawJobInput) => r.apply_url?.endsWith('/102'))?.is_remote_flag, false);

    const v2 = await repo.fetchEightfold({ id: 'hsbc', name: 'HSBC', ats: { type: 'eightfold', host: 'hsbc.eightfold.ai', domain: 'hsbc.com', api_mode: 'v2' } });
    assert.equal(v2.state, 'ok');
    assert.equal(v2.rows.length, 1);
    assert.equal(v2.rows[0].is_remote_flag, true);

    const wk = await repo.fetchWorkableDirect({ id: 'fairmoney', name: 'FairMoney', ats: { type: 'workable', slug: 'fairmoney' } });
    assert.equal(wk.state, 'ok');
    assert.equal(wk.rows[0].is_remote_flag, true);
    assert.equal(wk.rows[0].apply_url, 'https://apply.workable.com/fairmoney/j/ABC123/');
  });

  it('merge: fast mode preserves prior LinkedIn/Workday archive entries and in_latest_scan', () => {
    const liJob = job({ id: 'li-keep', in_latest_scan: true, platforms: ['linkedin'] });
    repo.store.jobs = { 'li-keep': liJob };
    repo.store.status.ats = { wd1: { name: 'WD1', type: 'workday', state: 'ok' } };
    repo.store.status.queries = [{ id: 'CR-01', kind: 'skill', label: 'c', vertical: 'retail_consumer', set: 's', keywords: 'k', location: 'India', window_hours: 1080, state: 'ok', returned: 5, pages: 1, capped: false, remote_filter: true }];
    repo.mergeBatchResults(
      [{ batch: { batch: 1, total_batches: 4, state: 'ok', started: iso(0.1), finished: iso(0), duration_seconds: 5, employers_assigned: 1, ats_attempted: 0, ats_ok: 0, remote_boards_attempted: 0, remote_boards_ok: 0, linkedin_queries_attempted: 0, linkedin_queries_ok: 0, observations: 0 }, observations: [], queries: [], ats: {}, remote_boards: {} }],
      'fast',
      'schedule_2h_fast'
    );
    assert.equal(repo.store.jobs['li-keep'].in_latest_scan, true);
    assert.ok(repo.store.status.ats.wd1);
    assert.equal(repo.store.status.queries.length, 1);
  });
});

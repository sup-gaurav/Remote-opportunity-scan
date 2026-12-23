import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_SCORING_CONFIG, EMPLOYERS, REMOTE_BOARD_SOURCES, SKILL_QUERIES, VERTICALS } from './config.ts';
import {
  RemoteCreditRiskScorer,
  buildLinkedinRemoteUrl,
  evaluateLiveJob,
  isDirectJobUrl,
  nextScheduledRunUtc,
  normTitle,
  parseRelativeBounds,
  resolveDirectApplyUrl,
  stableId,
} from './scoring.ts';
import type { RawJobInput } from './types.ts';

function makeJob(overrides: Partial<RawJobInput> = {}): RawJobInput {
  const nowIso = new Date().toISOString();
  return {
    id: 'test-job-1',
    title: 'AVP, Credit Risk Analytics',
    company: 'Experian',
    location: 'Remote · India',
    is_remote_flag: true,
    description:
      'Lead credit risk analytics, scorecard monitoring, and portfolio strategy across retail lending portfolios with IFRS 9 and vintage roll-rate analysis.',
    posted_at: nowIso,
    first_seen: nowIso,
    last_seen: nowIso,
    platforms: ['linkedin'],
    sources: [{ platform: 'linkedin', url: 'https://www.linkedin.com/jobs/view/123', via: ['V1-01'] }],
    applicants_n: 20,
    ...overrides,
  };
}

describe('RemoteCreditRiskScorer — Tool Priority Hierarchy (SAS > SQL > Python > Excel)', () => {
  const scorer = new RemoteCreditRiskScorer(DEFAULT_SCORING_CONFIG, EMPLOYERS, VERTICALS);

  it('scores SAS > SQL > Python > Excel strictly in priority order on identical roles', () => {
    const baseDesc =
      'Lead retail credit risk analytics, portfolio vintage analysis, scorecard tracking, and IFRS 9 loss forecasting for consumer lending.';

    const sasJob = scorer.score(makeJob({ description: `${baseDesc} Required tool: SAS Enterprise Guide and Base SAS.` }));
    const sqlJob = scorer.score(makeJob({ description: `${baseDesc} Required tool: SQL (Snowflake & PostgreSQL).` }));
    const pyJob = scorer.score(makeJob({ description: `${baseDesc} Required tool: Python (pandas & scikit-learn).` }));
    const xlJob = scorer.score(makeJob({ description: `${baseDesc} Required tool: Advanced Excel and VBA pivot tables.` }));

    assert.ok(sasJob.score && sqlJob.score && pyJob.score && xlJob.score);
    assert.equal(sasJob.score.tools, 10);
    assert.equal(sqlJob.score.tools, 7);
    assert.equal(pyJob.score.tools, 5);
    assert.equal(xlJob.score.tools, 3);

    assert.ok(sasJob.score.total > sqlJob.score.total, 'SAS must outscore SQL');
    assert.ok(sqlJob.score.total > pyJob.score.total, 'SQL must outscore Python');
    assert.ok(pyJob.score.total > xlJob.score.total, 'Python must outscore Excel');
  });

  it('awards full 25/25 tool points when SAS + SQL + Python + Excel are all in the JD', () => {
    const fullStack = scorer.score(
      makeJob({
        description:
          'Credit risk analytics role building retail scorecards, IFRS 9 ECL monitoring, and vintage roll-rate reporting using SAS, SQL, Python, and Excel VBA.',
      })
    );
    assert.ok(fullStack.score);
    assert.equal(fullStack.score.tools, 25);
    assert.deepEqual(fullStack.matched.priority_tools, ['SAS', 'SQL', 'Python', 'Excel']);
    assert.equal(fullStack.band, 'Tier 1');
  });

  it('scores Power BI (+3) and AWS (+2) as primary priority tools and classifies Data & BI vertical', () => {
    const pbiJob = scorer.score(
      makeJob({
        title: 'Senior Analytics Manager',
        location: 'Remote · India',
        description:
          '8+ years experience leading enterprise analytics, KPI dashboards, and cloud pipelines using SQL, Python, Power BI, and AWS Redshift.',
      })
    );
    assert.ok(pbiJob.score);
    assert.equal(pbiJob.excluded, null);
    assert.equal(pbiJob.primary_vertical, 'data_bi_analytics');
    assert.equal(pbiJob.score.tool_points['Power BI'], 3);
    assert.equal(pbiJob.score.tool_points.AWS, 2);
    assert.ok(pbiJob.matched.priority_tools.includes('Power BI'));
    assert.ok(pbiJob.matched.priority_tools.includes('AWS'));
  });
});

describe('RemoteCreditRiskScorer — Strict Remote-Only Gating', () => {
  const scorer = new RemoteCreditRiskScorer(DEFAULT_SCORING_CONFIG, EMPLOYERS, VERTICALS);

  it('excludes onsite-only roles with reason non_remote', () => {
    const onsite = scorer.score(
      makeJob({
        location: 'Mumbai, Maharashtra, India (On-site)',
        is_remote_flag: false,
        description:
          'On-site Mumbai credit risk analytics role (5 days in office, no remote). Uses SAS, SQL, Python, and Excel for retail credit portfolios.',
      })
    );
    assert.equal(onsite.is_remote, false);
    assert.equal(onsite.excluded, 'non_remote');
    assert.equal(onsite.band, null);
  });

  it('accepts Remote India, Remote Global, and WFH roles', () => {
    const remoteIndia = scorer.score(makeJob({ location: 'Work From Home, Bengaluru, India', is_remote_flag: false }));
    const remoteGlobal = scorer.score(makeJob({ location: 'Remote · Worldwide', is_remote_flag: true }));

    assert.equal(remoteIndia.is_remote, true);
    assert.equal(remoteIndia.remote_type, 'remote_india');
    assert.equal(remoteIndia.excluded, null);

    assert.equal(remoteGlobal.is_remote, true);
    assert.equal(remoteGlobal.remote_type, 'remote_global');
    assert.equal(remoteGlobal.excluded, null);
  });

  it('excludes hybrid and in-office roles in title or JD EVEN WHEN is_remote_flag is true', () => {
    const cases: Array<{ label: string; overrides: Partial<RawJobInput> }> = [
      {
        label: 'hybrid in title',
        overrides: { title: 'VP, Credit Risk Analytics (Hybrid)', location: 'Remote · London', is_remote_flag: true },
      },
      {
        label: 'hybrid operating model in JD',
        overrides: {
          location: 'Remote · Athens',
          is_remote_flag: true,
          description: 'Credit risk analytics role with SAS, SQL, Python. Experience great flexibility under our hybrid operating model across our offices.',
        },
      },
      {
        label: 'hybrid work environment in JD',
        overrides: {
          location: 'Remote · Toronto, ON',
          is_remote_flag: true,
          description: 'Credit risk modeling using SAS and SQL. We are committed to cultivating an inclusive, hybrid work environment.',
        },
      },
      {
        label: '3 days in-office and 2 days remote',
        overrides: {
          location: 'Remote · London, UK',
          is_remote_flag: true,
          description: 'Credit risk analytics with SAS, SQL. Working Pattern: 3 days in-office (Tuesday-Thursday) and 2 days remote.',
        },
      },
      {
        label: 'three days a week in the office',
        overrides: {
          location: 'Remote · UK',
          is_remote_flag: true,
          description: 'Credit risk analytics with SAS, SQL. You will spend three days a week in the office.',
        },
      },
      {
        label: 'in-office work 2 days a week',
        overrides: {
          location: 'Remote, US',
          is_remote_flag: true,
          description: 'Credit risk analytics with SAS, SQL. This is a remote role in the US, however those local to HQ will require in-office work 2 days a week.',
        },
      },
      {
        label: 'not remote-only disclaimer',
        overrides: {
          location: 'Remote · United States',
          is_remote_flag: true,
          description: 'Credit risk analytics with SAS, SQL. We are a remote-first, but not remote-only company with mandatory quarterly working sessions.',
        },
      },
      {
        label: 'in-office and work from home',
        overrides: {
          location: 'Remote · Chicago, IL',
          is_remote_flag: true,
          description: 'Credit risk analytics with SAS, SQL. We combine the best of both worlds: in-office and work from home.',
        },
      },
      {
        label: 'in-office perks',
        overrides: {
          location: 'Remote · New York, NY',
          is_remote_flag: true,
          description: 'Credit risk analytics with SAS, SQL. Benefits include In-office perks: lunch, snacks, drinks, and more.',
        },
      },
    ];

    for (const tc of cases) {
      const scored = scorer.score(makeJob(tc.overrides));
      assert.equal(scored.is_remote, false, `Expected non-remote for case: ${tc.label}`);
      assert.equal(scored.excluded, 'non_remote', `Expected excluded=non_remote for case: ${tc.label}`);
      assert.equal(scored.band, null, `Expected null band for case: ${tc.label}`);
    }
  });

  it('excludes negative remote disclaimers and unverified city-only roles', () => {
    const notRemote = scorer.score(
      makeJob({
        location: 'Charlotte, NC',
        is_remote_flag: false,
        description: 'Credit risk analytics with SAS, SQL, Python. This is not a remote position. No remote work available.',
      })
    );
    assert.equal(notRemote.is_remote, false);
    assert.equal(notRemote.excluded, 'non_remote');

    const cityOnly = scorer.score(
      makeJob({
        location: 'Mountain View, CA',
        is_remote_flag: false,
        description: 'Lead credit risk analytics for distributed systems and virtual cards using SAS, SQL, and Python.',
      })
    );
    assert.equal(cityOnly.is_remote, false);
    assert.equal(cityOnly.excluded, 'non_remote');

    const wfhPerkOnly = scorer.score(
      makeJob({
        location: 'Sydney, New South Wales, Australia',
        is_remote_flag: false,
        description: 'Credit risk modeling using Python and SQL. Benefits include Reimbursement for work from home equipment.',
      })
    );
    assert.equal(wfhPerkOnly.is_remote, false);
    assert.equal(wfhPerkOnly.excluded, 'non_remote');
  });

  it('preserves genuine remote roles with harmless business phrases like in-person merchant network or hybrid PD model', () => {
    const merchantNet = scorer.score(
      makeJob({
        location: 'Remote · Worldwide',
        is_remote_flag: false,
        description:
          'Credit risk analytics role using SAS, SQL, Python for our nationwide, in-person merchant network of 30,000+ locations. This is a 100% remote position.',
      })
    );
    assert.equal(merchantNet.is_remote, true);
    assert.equal(merchantNet.excluded, null);

    const hybridModel = scorer.score(
      makeJob({
        title: 'AVP, Credit Risk Analytics (Remote)',
        location: 'India',
        is_remote_flag: false,
        description:
          'Build a hybrid PD statistical model for retail credit risk portfolios using SAS, SQL, and Python. Work from home anywhere in India.',
      })
    );
    assert.equal(hybridModel.is_remote, true);
    assert.equal(hybridModel.remote_type, 'remote_india');
    assert.equal(hybridModel.excluded, null);
  });

  it('excludes non-India country-restricted remote roles (US/UK/CA/EU-only) as geo_restricted', () => {
    const geoCases: Array<{ label: string; overrides: Partial<RawJobInput> }> = [
      { label: 'US remote', overrides: { location: 'Remote · United States', is_remote_flag: true } },
      { label: 'UK remote', overrides: { location: 'Cardiff, London or Remote (UK)', is_remote_flag: true } },
      { label: 'Canada remote', overrides: { location: 'Remote · Canada', is_remote_flag: true } },
      { label: 'LATAM remote', overrides: { location: 'Remote · Argentina, Colombia, Mexico, Peru', is_remote_flag: true } },
      {
        label: 'JD US-only work authorization lock',
        overrides: {
          location: 'Remote · Worldwide',
          is_remote_flag: true,
          description: 'Credit risk analytics using SAS, SQL, Python. Must be authorized to work in the United States.',
        },
      },
    ];
    for (const tc of geoCases) {
      const scored = scorer.score(makeJob(tc.overrides));
      assert.equal(scored.is_remote, false, `Should reject geo-restricted role: ${tc.label}`);
      assert.equal(scored.excluded, 'geo_restricted', `Expected excluded=geo_restricted for: ${tc.label}`);
      assert.equal(scored.band, null);
    }

    const trueAnywhere = scorer.score(
      makeJob({
        location: 'Remote · Anywhere',
        is_remote_flag: true,
        description: 'Senior credit risk analytics using SAS, SQL, Python, Power BI, and AWS. Work from anywhere in the world.',
      })
    );
    assert.equal(trueAnywhere.is_remote, true);
    assert.equal(trueAnywhere.remote_type, 'remote_global');
    assert.equal(trueAnywhere.excluded, null);
  });

  it('targets 8+ years experience and excludes junior/early-career titles and 0-2 yr JDs', () => {
    const jrTitle = scorer.score(makeJob({ title: 'Junior Credit Risk Analyst' }));
    assert.equal(jrTitle.excluded, 'junior');

    const jrJd = scorer.score(
      makeJob({
        title: 'Credit Risk Analyst',
        description: 'Credit risk analytics with SAS and SQL. Requires 0-2 years of experience.',
      })
    );
    assert.equal(jrJd.excluded, 'junior');

    const senior8Yr = scorer.score(
      makeJob({
        title: 'Credit Risk Specialist',
        description: 'Credit risk analytics using SAS, SQL, Python. Requires 8+ years of experience in retail credit.',
      })
    );
    assert.ok(senior8Yr.score);
    assert.equal(senior8Yr.excluded, null);
    assert.equal(senior8Yr.score.seniority, 8);
  });
});

describe('RemoteCreditRiskScorer — 5 Credit Risk Analytics Verticals', () => {
  const scorer = new RemoteCreditRiskScorer(DEFAULT_SCORING_CONFIG, EMPLOYERS, VERTICALS);

  it('classifies each of the 5 verticals accurately', () => {
    const v1 = scorer.classifyVerticals(
      'Senior Manager, Retail Credit Card & Bureau Scorecard Analytics',
      'Unsecured personal loan originations, FICO bureau scorecards, and mortgage risk.'
    );
    assert.equal(v1.primary, 'retail_consumer');

    const v2 = scorer.classifyVerticals(
      'VP, Wholesale & Corporate Credit Risk Analytics',
      'Commercial lending obligor rating models, counterparty credit risk (CCR), and SME portfolios.'
    );
    assert.equal(v2.primary, 'wholesale_corporate');

    const v3 = scorer.classifyVerticals(
      'Director, IFRS 9, CECL & Basel III Stress Testing Analytics',
      'Expected credit loss (ECL), PD/LGD/EAD regulatory capital, RWA, and CCAR macroeconomic scenarios.'
    );
    assert.equal(v3.primary, 'regulatory_ifrs9');

    const v4 = scorer.classifyVerticals(
      'Lead Credit Policy & Portfolio Strategy Analyst',
      'Vintage roll-rate analysis, credit line management, early warning systems (EWS), and loss forecasting.'
    );
    assert.equal(v4.primary, 'portfolio_strategy');

    const v5 = scorer.classifyVerticals(
      'VP, Independent Credit Model Validation & MRM',
      'SR 11-7 model risk management, model governance, PSI/CSI backtesting, and ongoing monitoring.'
    );
    assert.equal(v5.primary, 'model_risk_validation');
  });
});

describe('RemoteCreditRiskScorer — Exclusions, Freshness, Schedule & URLs', () => {
  const scorer = new RemoteCreditRiskScorer(DEFAULT_SCORING_CONFIG, EMPLOYERS, VERTICALS);

  it('excludes non-credit risk roles (market risk, fraud, software engineering)', () => {
    const market = scorer.score(makeJob({ title: 'VP, Market Risk & Liquidity Analytics' }));
    assert.equal(market.excluded, 'other_risk');

    const eng = scorer.score(makeJob({ title: 'Senior Java Software Engineer - Risk Platform' }));
    assert.equal(eng.excluded, 'engineering');
  });

  it('accepts Senior Data Engineer, Analytics Engineer, Power BI Developer & AWS Data Engineer into data_engineering', () => {
    const cases = [
      {
        title: 'Senior Data Engineer',
        description: 'Remote India role building ETL data pipelines on AWS, PySpark, Databricks, SQL, and Python. 8+ years experience.',
      },
      {
        title: 'Analytics Engineer',
        description: 'Remote Worldwide role building dbt models, Snowflake data warehouses, SQL, and Python analytics pipelines.',
      },
      {
        title: 'Power BI Developer',
        description: 'Remote India role developing enterprise Power BI dashboards, DAX models, SQL pipelines, and Excel packs.',
      },
      {
        title: 'AWS Data Engineer',
        description: 'Remote India role architecting AWS Glue, Redshift, S3 lakehouse pipelines using Python and SQL.',
      },
    ];
    for (const tc of cases) {
      const scored = scorer.score(makeJob({ title: tc.title, company: 'Canonical', location: 'Remote · India', description: tc.description }));
      assert.equal(scored.excluded, null, `Expected ${tc.title} to pass, got excluded=${scored.excluded}`);
      assert.equal(scored.primary_vertical, 'data_engineering', `Expected data_engineering for ${tc.title}, got ${scored.primary_vertical}`);
    }
  });

  it('excludes stale postings older than 7 days (168h) in both score() and evaluateLiveJob()', () => {
    const now = Date.now();
    const staleIso = new Date(now - 200 * 3_600_000).toISOString();
    const stale = scorer.score(makeJob({ posted_at: staleIso }), now);
    assert.equal(stale.excluded, 'stale_posting');
    assert.equal(stale.band, null);

    const freshJob = scorer.score(makeJob({ posted_at: new Date(now - 3 * 3_600_000).toISOString() }), now);
    const live5DaysLater = evaluateLiveJob(freshJob, DEFAULT_SCORING_CONFIG, now + 5 * 24 * 3_600_000);
    assert.equal(live5DaysLater.live_excluded, null);

    const live9DaysLater = evaluateLiveJob(freshJob, DEFAULT_SCORING_CONFIG, now + 9 * 24 * 3_600_000);
    assert.equal(live9DaysLater.live_excluded, 'stale_posting');
    assert.equal(live9DaysLater.live_band, null);
  });

  it('decays live score as posting ages past 12h and 72h', () => {
    const now = Date.now();
    const freshJob = scorer.score(makeJob({ posted_at: new Date(now - 3 * 3_600_000).toISOString() }), now);
    const liveNow = evaluateLiveJob(freshJob, DEFAULT_SCORING_CONFIG, now);
    const live5DaysLater = evaluateLiveJob(freshJob, DEFAULT_SCORING_CONFIG, now + 5 * 24 * 3_600_000);
    assert.ok(liveNow.live_fresh > live5DaysLater.live_fresh);
    assert.ok(liveNow.live_total >= live5DaysLater.live_total);
  });

  it('computes 6-hour schedule runs at 00:30, 06:30, 12:30, and 18:30 UTC', () => {
    const early = new Date('2026-05-01T01:00:00Z');
    assert.equal(nextScheduledRunUtc(early).toISOString(), '2026-05-01T06:30:00.000Z');

    const morning = new Date('2026-05-01T08:15:00Z');
    assert.equal(nextScheduledRunUtc(morning).toISOString(), '2026-05-01T12:30:00.000Z');

    const afternoon = new Date('2026-05-01T14:00:00Z');
    assert.equal(nextScheduledRunUtc(afternoon).toISOString(), '2026-05-01T18:30:00.000Z');

    const evening = new Date('2026-05-01T20:00:00Z');
    assert.equal(nextScheduledRunUtc(evening).toISOString(), '2026-05-02T00:30:00.000Z');
  });

  it('embeds LinkedIn remote work-type filter f_WT=2 and normalizes dedup keys', () => {
    const url = buildLinkedinRemoteUrl('"credit risk analytics" AND SAS', 'India', 86400);
    assert.ok(url.includes('f_WT=2'));
    assert.equal(normTitle('Sr. VP - Credit Risk Analytics (Remote)'), 'senior vice president credit risk analytics');
    assert.equal(stableId('Experian', 'Credit Risk Analytics'), stableId('experian', 'credit risk analytics'));
    const rel = parseRelativeBounds('6 hours ago');
    assert.ok(rel && rel.precision === 'hour' && rel.low <= 6 && rel.high >= 6);
  });
});

describe('Expanded Employer Catalog, ATS Coverage & 3-Batch Distribution', () => {
  it('contains 470+ unique target employers evenly balanced across batches 1, 2, and 3', () => {
    assert.ok(EMPLOYERS.length >= 470, `Expected >= 470 employers, got ${EMPLOYERS.length}`);
    const ids = new Set(EMPLOYERS.map((e) => e.id));
    assert.equal(ids.size, EMPLOYERS.length, 'Employer IDs must be strictly unique');

    const b1 = EMPLOYERS.filter((e) => e.batch === 1).length;
    const b2 = EMPLOYERS.filter((e) => e.batch === 2).length;
    const b3 = EMPLOYERS.filter((e) => e.batch === 3).length;
    assert.ok(b1 >= 100 && b2 >= 100 && b3 >= 100, `Unbalanced batches: ${b1}, ${b2}, ${b3}`);
  });

  it('configures 180+ live ATS feeds across all 6 vendors and distributes them across 3 batches', () => {
    const atsEmployers = EMPLOYERS.filter((e) => Boolean(e.ats));
    assert.ok(atsEmployers.length >= 180, `Expected >= 180 ATS feeds, got ${atsEmployers.length}`);
    const vendors = new Set(atsEmployers.map((e) => e.ats!.type));
    for (const expected of ['workday', 'oracle', 'greenhouse', 'lever', 'smartrecruiters', 'ashby'] as const) {
      assert.ok(vendors.has(expected), `Missing ATS vendor: ${expected}`);
    }
    for (const b of [1, 2, 3] as const) {
      const count = atsEmployers.filter((e) => e.batch === b).length;
      assert.ok(count >= 40, `Batch ${b} has too few ATS feeds: ${count}`);
    }
  });

  it('configures 14+ established non-LinkedIn remote job boards and 70+ India/Worldwide vertical queries across 7 verticals', () => {
    assert.ok(REMOTE_BOARD_SOURCES.length >= 14, `Expected >= 14 remote job boards, got ${REMOTE_BOARD_SOURCES.length}`);
    for (const expected of ['realworkfromanywhere', 'jobspresso', 'nodesk', 'getonboard', 'pythonorg', 'landingjobs', 'hasjob'] as const) {
      assert.ok(REMOTE_BOARD_SOURCES.some((s) => s.id === expected), `Missing remote board: ${expected}`);
    }
    for (const b of [1, 2, 3] as const) {
      assert.ok(REMOTE_BOARD_SOURCES.some((s) => s.batch === b), `No remote job board assigned to batch ${b}`);
    }
    assert.ok(SKILL_QUERIES.length >= 70, `Expected >= 70 skill queries, got ${SKILL_QUERIES.length}`);
    for (const q of SKILL_QUERIES) {
      assert.ok(
        q.location === 'India' || q.location === 'Worldwide',
        `Query ${q.id} should only target India or Worldwide, got ${q.location}`
      );
    }
    for (const v of ['retail_consumer', 'wholesale_corporate', 'regulatory_ifrs9', 'portfolio_strategy', 'model_risk_validation', 'data_bi_analytics'] as const) {
      const count = SKILL_QUERIES.filter((q) => q.vertical === v).length;
      assert.ok(count >= 7, `Vertical ${v} expected >= 7 queries, got ${count}`);
    }
    const deCount = SKILL_QUERIES.filter((q) => q.vertical === 'data_engineering').length;
    assert.ok(deCount >= 14, `Vertical data_engineering expected >= 14 queries, got ${deCount}`);
  });
});

describe('Direct Job Apply URL Validation & Exclusion Gate', () => {
  const scorer = new RemoteCreditRiskScorer(DEFAULT_SCORING_CONFIG, EMPLOYERS, VERTICALS);

  it('rejects generic career portals and LinkedIn search URLs', () => {
    const badUrls = [
      'https://www.synchronycareers.com/',
      'https://aexp.eightfold.ai/careers',
      'https://www.experian.com/careers',
      'https://jobs.citi.com/',
      'https://stripe.com/jobs',
      'https://ramp.com/careers',
      'https://fico.wd1.myworkdayjobs.com/External',
      'https://genpact.wd108.myworkdayjobs.com/External_Careers',
      'https://jpmc.fa.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1001/jobs',
      'https://www.linkedin.com/jobs/search/?keywords=Credit+Risk&f_WT=2',
      'https://www.pwc.in/careers.html',
      'https://careers.db.com/',
      'https://www.affirm.com/careers',
      'https://jobs.discover.com/',
      'https://remotive.com/api/remote-jobs',
    ];
    for (const u of badUrls) {
      assert.equal(isDirectJobUrl(u), false, `Should reject generic portal URL: ${u}`);
    }
  });

  it('accepts direct individual job posting and apply URLs across all supported sources', () => {
    const goodUrls = [
      'https://www.linkedin.com/jobs/view/4486916599',
      'https://citi.wd5.myworkdayjobs.com/2/job/London--United-Kingdom/Credit-Officer_261013900',
      'https://jpmc.fa.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1001/job/210551234',
      'https://job-boards.greenhouse.io/monzo/jobs/8023162',
      'https://careers.upstart.com/jobs?gh_jid=8498995',
      'https://jobs.ashbyhq.com/ramp/55bd9ab4-8edc-4493-b577-4277ad2f9ae6/application',
      'https://jobs.lever.co/cred/12345678-abcd-ef01-2345-6789abcdef01',
      'https://jobs.smartrecruiters.com/Experian/744000012345678',
      'https://himalayas.app/companies/umb-bank/jobs/model-risk-analyst?utm_source=api',
      'https://remotive.com/remote-jobs/data/senior-credit-risk-analyst-2091138',
      'https://jobicy.com/jobs/163556-manager-business-risk-and-ai-automation',
      'https://www.workingnomads.com/job/go/2104337/',
      'https://remoteok.com/remote-jobs/remote-credit-risk-analyst-1139321',
      'https://weworkremotely.com/remote-jobs/acme-senior-risk-analyst',
      'https://www.arbeitnow.com/jobs/companies/acme/credit-risk-analyst-223361',
      'https://landing.jobs/at/wellhub/senior-data-engineer',
      'https://hasjob.co/example.in/ab12c',
      'https://www.python.org/jobs/8239/',
      'https://www.getonbrd.com/jobs/senior-data-engineer-remote',
    ];
    for (const u of goodUrls) {
      assert.equal(isDirectJobUrl(u), true, `Should accept direct job URL: ${u}`);
    }
  });

  it('excludes jobs lacking any direct apply URL with reason no_direct_apply_url', () => {
    const portalOnly = scorer.score(
      makeJob({
        apply_url: 'https://www.synchronycareers.com/',
        sources: [{ platform: 'linkedin', url: 'https://www.linkedin.com/jobs/search/?keywords=Synchrony', via: ['V1-01'] }],
      })
    );
    assert.equal(portalOnly.excluded, 'no_direct_apply_url');
    assert.equal(portalOnly.band, null);
    assert.equal(portalOnly.apply_url, null);
  });

  it('prefers direct external ATS apply URL over LinkedIn view URL', () => {
    const resolved = resolveDirectApplyUrl({
      apply_url: 'https://www.linkedin.com/jobs/view/4486916599',
      sources: [
        { platform: 'linkedin', url: 'https://www.linkedin.com/jobs/view/4486916599' },
        { platform: 'workday', url: 'https://citi.wd5.myworkdayjobs.com/2/job/London--United-Kingdom/Credit-Officer_261013900' },
      ],
    });
    assert.equal(
      resolved,
      'https://citi.wd5.myworkdayjobs.com/2/job/London--United-Kingdom/Credit-Officer_261013900'
    );
  });
});

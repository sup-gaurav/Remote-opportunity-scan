import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_SCORING_CONFIG, EMPLOYERS, REMOTE_BOARD_SOURCES, SKILL_QUERIES, VERTICALS } from './config.ts';
import {
  RemoteCreditRiskScorer,
  bestPostedAndRepost,
  buildLinkedinRemoteUrl,
  canonicalJobId,
  computeRoleKey,
  decodeHtmlEntities,
  dedupArchiveJobs,
  evaluateLiveJob,
  isDirectJobUrl,
  isGenericGradeTitle,
  nextScheduledRunUtc,
  normCompany,
  normTitle,
  normalizeSourceUrl,
  parseRelativeBounds,
  resolveDirectApplyUrl,
  separateHtmlBlockTags,
  stableId,
} from './scoring.ts';
import { buildDigestMarkdown, buildSeedDataset } from './seed.ts';
import { buildSiteConfig } from './config.ts';
import { RELEVANT_TITLE_RE, creditTitleKind, resolveLane } from './lanes.ts';
import {
  applyMarkChange,
  computeSharedUrls,
  jobMarkFingerprints,
  syncMarksWithJobs,
  type TrackingStatus,
} from '../utils/format.ts';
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

  it('expires data/BI roles after 7 days and credit risk roles after 45, in score() and evaluateLiveJob()', () => {
    const now = Date.now();
    const at = (days: number) => new Date(now - days * 24 * 3_600_000).toISOString();
    const dataDesc = 'Build SQL and Python pipelines, Power BI dashboards and KPI reporting on AWS. 8+ years experience in data teams.';
    const data = (days: number) =>
      scorer.score(makeJob({ title: 'Senior Data Engineer', description: dataDesc, posted_at: at(days) }), now);
    assert.equal(data(5).lane, 'data');
    assert.equal(data(5).excluded, null);
    assert.equal(data(9).excluded, 'stale_posting');
    assert.equal(data(9).band, null);

    const credit = (days: number) => scorer.score(makeJob({ posted_at: at(days) }), now);
    assert.equal(credit(9).lane, 'credit');
    assert.equal(credit(9).excluded, null);
    assert.equal(credit(44).excluded, null);
    assert.equal(credit(46).excluded, 'stale_posting');

    const later = (job: ReturnType<typeof data>, days: number) =>
      evaluateLiveJob(job, DEFAULT_SCORING_CONFIG, now + days * 24 * 3_600_000).live_excluded;
    assert.equal(later(data(0), 5), null);
    assert.equal(later(data(0), 9), 'stale_posting');
    assert.equal(later(credit(0), 9), null);
    assert.equal(later(credit(0), 46), 'stale_posting');
  });

  it('decays live score as posting ages past 12h and 72h', () => {
    const now = Date.now();
    const freshJob = scorer.score(makeJob({ posted_at: new Date(now - 3 * 3_600_000).toISOString() }), now);
    const liveNow = evaluateLiveJob(freshJob, DEFAULT_SCORING_CONFIG, now);
    const live5DaysLater = evaluateLiveJob(freshJob, DEFAULT_SCORING_CONFIG, now + 5 * 24 * 3_600_000);
    assert.ok(liveNow.live_fresh > live5DaysLater.live_fresh);
    assert.ok(liveNow.live_total >= live5DaysLater.live_total);
  });

  it('computes 4-hour odd-time schedule runs for cron 17 1,5,9,13,17,21 * * *', () => {
    const early = new Date('2026-05-01T00:30:00Z');
    assert.equal(nextScheduledRunUtc(early).toISOString(), '2026-05-01T01:17:00.000Z');

    const morning = new Date('2026-05-01T05:18:00Z');
    assert.equal(nextScheduledRunUtc(morning).toISOString(), '2026-05-01T09:17:00.000Z');

    const exact = new Date('2026-05-01T13:17:00Z');
    assert.equal(nextScheduledRunUtc(exact).toISOString(), '2026-05-01T17:17:00.000Z');

    const lateNight = new Date('2026-05-01T22:00:00Z');
    assert.equal(nextScheduledRunUtc(lateNight).toISOString(), '2026-05-02T01:17:00.000Z');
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
    for (const expected of ['realworkfromanywhere', 'jobspresso', 'nodesk', 'getonboard', 'pythonorg', 'hasjob', 'serper_jobs', 'adzuna', 'jooble'] as const) {
      assert.ok(REMOTE_BOARD_SOURCES.some((s) => s.id === expected), `Missing remote board: ${expected}`);
    }
    for (const b of [1, 2, 3] as const) {
      assert.ok(REMOTE_BOARD_SOURCES.some((s) => s.batch === b), `No remote job board assigned to batch ${b}`);
    }
    assert.ok(SKILL_QUERIES.length >= 70, `Expected >= 70 skill queries, got ${SKILL_QUERIES.length}`);
    const queryIds = new Set<string>();
    const explicitRemoteRe = /\bremote\b|remotely|work from home|\bwfh\b|work from anywhere|home[- ]based/i;
    for (const q of SKILL_QUERIES) {
      assert.ok(!queryIds.has(q.id), `Duplicate skill query ID: ${q.id}`);
      queryIds.add(q.id);
      assert.ok(
        q.location === 'India' || q.location === 'Worldwide' || q.location.endsWith(', India'),
        `Query ${q.id} should only target India, India metro hubs, or Worldwide, got ${q.location}`
      );
      assert.ok(
        explicitRemoteRe.test(q.keywords),
        `Query ${q.id} must include an explicit remote keyword (LinkedIn guest API ignores f_WT=2): ${q.keywords}`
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
      'https://apply.workable.com/fairmoney/j/6A34E76367/',
      'https://clearrisk.bamboohr.com/careers/39',
      'https://www.instahyre.com/job-32145-credit-risk-lead/',
      'https://www.efinancialcareers.com/jobs-credit-risk-vp.id22334455',
      'https://in.indeed.com/viewjob?jk=1234abcd5678',
      'https://citi.eightfold.ai/careers/job/859037987261',
      'https://hsbc.eightfold.ai/careers?pid=563774612804921&domain=hsbc.com',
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

describe('Canonical Deduplication, Generic Titles & Repost Detection', () => {
  const scorer = new RemoteCreditRiskScorer(DEFAULT_SCORING_CONFIG, EMPLOYERS, VERTICALS);

  it('(a) collapses multi-city & duplicate-URL jobs, strips tracking params, preserves alt_ids & remaps touched', () => {
    const t1 = '2026-12-22T08:00:00.000Z';
    const t2 = '2026-12-22T10:00:00.000Z';
    const t3 = '2026-12-22T12:00:00.000Z';

    assert.equal(
      normalizeSourceUrl('https://www.linkedin.com/jobs/view/4486916599/?position=3&pageNum=0&trk=public_jobs_jserp#top'),
      'https://www.linkedin.com/jobs/view/4486916599'
    );
    assert.equal(
      normalizeSourceUrl('https://boards.greenhouse.io/acme/jobs/12345?utm_source=li&refId=abc&keep=1#apply'),
      'https://boards.greenhouse.io/acme/jobs/12345?keep=1'
    );

    const jobA = makeJob({
      id: 'city-a',
      title: 'Senior Credit Risk Analyst',
      company: 'Experian',
      location: 'Bengaluru, India',
      first_seen: t1,
      last_seen: t1,
      posted_at: t1,
      description: 'Short desc',
      apply_url: 'https://boards.greenhouse.io/experian/jobs/999?utm_source=jobboard',
      sources: [{ platform: 'greenhouse', job_id: '999', url: 'https://boards.greenhouse.io/experian/jobs/999?utm_source=jobboard', via: ['ats'] }],
    });
    const jobB = makeJob({
      id: 'city-b',
      title: 'Senior Credit Risk Analyst',
      company: 'Experian',
      location: 'Remote · Mumbai, India',
      first_seen: t2,
      last_seen: t2,
      posted_at: t2,
      description:
        'Full detailed credit risk analytics JD covering retail scorecards, SAS Enterprise Guide, SQL Snowflake, Python pandas, and IFRS 9 ECL monitoring across India portfolios.',
      apply_url: 'https://boards.greenhouse.io/experian/jobs/999?utm_campaign=fall&trackingId=xyz',
      sources: [{ platform: 'greenhouse', job_id: '999', url: 'https://boards.greenhouse.io/experian/jobs/999?utm_campaign=fall', via: ['board'] }],
    });
    const jobC = makeJob({
      id: 'city-c',
      title: 'Senior Credit Risk Analyst',
      company: 'Experian',
      location: 'Remote · Pune, India',
      first_seen: t3,
      last_seen: t3,
      posted_at: t3,
      apply_url: 'https://www.linkedin.com/jobs/view/777777?position=1&trk=abc',
      sources: [{ platform: 'linkedin', job_id: '777777', url: 'https://www.linkedin.com/jobs/view/777777?position=1&trk=abc', via: ['li'] }],
    });

    const touched = new Set(['city-b', 'city-c']);
    const dedup = dedupArchiveJobs({ 'city-a': jobA, 'city-b': jobB, 'city-c': jobC }, touched);
    assert.equal(Object.keys(dedup.jobs).length, 1);
    assert.equal(dedup.mergedCount, 2);

    const canon = dedup.jobs['city-a'];
    assert.ok(canon, 'Earliest first_seen ID must remain canonical');
    assert.deepEqual(canon.alt_ids?.sort(), ['city-b', 'city-c']);
    assert.ok(touched.has('city-a') && !touched.has('city-b') && !touched.has('city-c'));
    assert.equal(canon.location, 'Remote · Mumbai, India');
    assert.ok(canon.cities && canon.cities.length >= 3, `Expected >= 3 merged cities, got ${canon.cities}`);
    assert.ok((canon.description?.length ?? 0) > 100, 'Longest description must be kept');
    assert.equal(canon.apply_url, 'https://boards.greenhouse.io/experian/jobs/999');
  });

  it('(b) collapses generic grade titles with identical >=60-char descriptions while keeping distinct ones separate', () => {
    assert.equal(isGenericGradeTitle('Manager'), true);
    assert.equal(isGenericGradeTitle('Senior Analyst'), true);
    assert.equal(isGenericGradeTitle('Lead Expert'), true);
    assert.equal(isGenericGradeTitle('Senior Data Engineer'), false);
    assert.equal(isGenericGradeTitle('Credit Risk Manager'), false);

    const descSame =
      'Lead enterprise retail credit risk strategy, IFRS 9 expected credit loss modeling, and SAS/SQL portfolio governance across consumer lending books worldwide.';
    const descDiff =
      'Own commercial wholesale obligor rating models, counterparty credit exposure reporting, and Basel III regulatory capital optimization using Python and AWS.';

    const g1 = makeJob({
      id: 'gen-1',
      company: 'Barclays',
      title: 'Manager',
      description: descSame,
      first_seen: '2026-12-22T01:00:00Z',
      apply_url: 'https://www.linkedin.com/jobs/view/9001',
      sources: [{ platform: 'linkedin', job_id: '9001', url: 'https://www.linkedin.com/jobs/view/9001', via: ['V1-01'] }],
    });
    const g2 = makeJob({
      id: 'gen-2',
      company: 'Barclays',
      title: 'Senior Analyst',
      description: descSame,
      first_seen: '2026-12-22T02:00:00Z',
      apply_url: 'https://www.linkedin.com/jobs/view/9002',
      sources: [{ platform: 'linkedin', job_id: '9002', url: 'https://www.linkedin.com/jobs/view/9002', via: ['V1-01'] }],
    });
    const g3 = makeJob({
      id: 'gen-3',
      company: 'Barclays',
      title: 'Manager',
      description: descDiff,
      first_seen: '2026-12-22T03:00:00Z',
      apply_url: 'https://www.linkedin.com/jobs/view/9003',
      sources: [{ platform: 'linkedin', job_id: '9003', url: 'https://www.linkedin.com/jobs/view/9003', via: ['V1-01'] }],
    });
    const gShort1 = makeJob({
      id: 'gen-s1',
      company: 'Barclays',
      title: 'Lead Expert',
      description: 'Short generic text.',
      first_seen: '2026-12-22T04:00:00Z',
      apply_url: 'https://www.linkedin.com/jobs/view/9004',
      sources: [{ platform: 'linkedin', job_id: '9004', url: 'https://www.linkedin.com/jobs/view/9004', via: ['V1-01'] }],
    });
    const gShort2 = makeJob({
      id: 'gen-s2',
      company: 'Barclays',
      title: 'Lead Expert',
      description: 'Short generic text.',
      first_seen: '2026-12-22T05:00:00Z',
      apply_url: 'https://www.linkedin.com/jobs/view/9005',
      sources: [{ platform: 'linkedin', job_id: '9005', url: 'https://www.linkedin.com/jobs/view/9005', via: ['V1-01'] }],
    });

    assert.equal(computeRoleKey(g1).role_key, computeRoleKey(g2).role_key);
    assert.notEqual(computeRoleKey(g1).role_key, computeRoleKey(g3).role_key);
    assert.equal(computeRoleKey(gShort1).mergeable, false);

    const dedup = dedupArchiveJobs({ 'gen-1': g1, 'gen-2': g2, 'gen-3': g3, 'gen-s1': gShort1, 'gen-s2': gShort2 });
    assert.equal(Object.keys(dedup.jobs).length, 4, 'Identical >=60-char generic roles merge; distinct and <60-char stay separate');
    assert.deepEqual(dedup.jobs['gen-1'].alt_ids, ['gen-2']);

    const cidA = canonicalJobId('Experian', 'Senior Credit Risk Analyst', descSame, 'src-1');
    const cidB = canonicalJobId('Experian', 'Senior Credit Risk Analyst', descSame, 'src-2');
    assert.equal(cidA, cidB, 'Non-generic canonical ID must ignore location/source fallback');
  });

  it('(c) flags LinkedIn reposts >24h apart and returns the earliest LinkedIn posting date', () => {
    const oldLi = '2026-12-18T10:00:00.000Z';
    const newLi = '2026-12-22T10:00:00.000Z';
    const job = makeJob({
      posted_at: newLi,
      sources: [
        { platform: 'linkedin', job_id: '111', url: 'https://www.linkedin.com/jobs/view/111', posted_at: oldLi, via: ['V1-01'] },
        { platform: 'linkedin', job_id: '222', url: 'https://www.linkedin.com/jobs/view/222', posted_at: newLi, via: ['V1-01'] },
      ],
    });
    const meta = bestPostedAndRepost(job);
    assert.equal(meta.reposted, true);
    assert.equal(meta.posted_at, oldLi);
    assert.equal(meta.original_posted_at, oldLi);
  });

  it('(d) flags old ATS job (>14d older) reposted on LinkedIn with original_posted_at', () => {
    const atsDate = '2026-11-20T09:00:00.000Z';
    const liDate = '2026-12-22T09:00:00.000Z';
    const job = makeJob({
      posted_at: liDate,
      sources: [
        { platform: 'greenhouse', job_id: 'gh-42', url: 'https://boards.greenhouse.io/acme/jobs/42', posted_at: atsDate, via: ['ats'] },
        { platform: 'linkedin', job_id: 'li-42', url: 'https://www.linkedin.com/jobs/view/42', posted_at: liDate, via: ['V1-01'] },
      ],
    });
    const meta = bestPostedAndRepost(job);
    assert.equal(meta.reposted, true);
    assert.equal(meta.original_posted_at, atsDate);
  });

  it('(e) deduplicates Top-10 digest by role_key and ranks non-reposted ahead of reposted', () => {
    const cfg = buildSiteConfig(DEFAULT_SCORING_CONFIG, true);
    const seed = buildSeedDataset(cfg);
    const now = new Date().toISOString();
    const repostHigh = scorer.score(makeJob({
      id: 'rep-1',
      title: 'AVP, Credit Risk Analytics',
      company: 'Experian',
      reposted: true,
      description: 'Credit risk analytics with SAS, SQL, Python, Excel, Power BI, and AWS for IFRS 9 scorecards.',
      posted_at: now,
    }));
    const freshMid = scorer.score(makeJob({
      id: 'fresh-1',
      title: 'Senior Credit Risk Analyst',
      company: 'FICO',
      reposted: false,
      description: 'Credit risk analytics with SQL and Python.',
      posted_at: now,
    }));
    const md = buildDigestMarkdown([repostHigh, freshMid, { ...freshMid, id: 'fresh-dup' }], seed.status, cfg);
    const ficoIdx = md.indexOf('FICO');
    const expIdx = md.indexOf('Experian');
    assert.ok(ficoIdx > -1 && expIdx > -1 && ficoIdx < expIdx, 'Non-reposted role must rank ahead of reposted role in digest');
    assert.equal((md.match(/Senior Credit Risk Analyst/g) || []).length, 1, 'Duplicate role_key must appear only once in digest');
  });

  it('(f) persists skips across changed IDs via role_key, alt_ids, and non-shared normalized URLs without cross-contaminating shared URLs', () => {
    const sharedUrl = 'https://boards.greenhouse.io/acme/jobs/shared-1';
    const job1 = scorer.score(makeJob({
      id: 'old-1',
      company: 'Experian',
      title: 'Senior Credit Risk Manager',
      apply_url: 'https://boards.greenhouse.io/experian/jobs/unique-1?utm_source=old',
      sources: [{ platform: 'greenhouse', url: 'https://boards.greenhouse.io/experian/jobs/unique-1?utm_source=old', via: ['ats'] }],
    }));
    const sharedA = scorer.score(makeJob({
      id: 'shared-a',
      company: 'Acme',
      title: 'Credit Risk Analyst Alpha',
      apply_url: sharedUrl,
      sources: [{ platform: 'greenhouse', url: sharedUrl, via: ['ats'] }],
    }));
    const sharedB = scorer.score(makeJob({
      id: 'shared-b',
      company: 'Acme',
      title: 'Credit Risk Analyst Beta',
      apply_url: sharedUrl,
      sources: [{ platform: 'greenhouse', url: sharedUrl, via: ['ats'] }],
    }));

    const shared = computeSharedUrls([job1, sharedA, sharedB]);
    assert.ok(shared.has(sharedUrl));
    const fpsA = jobMarkFingerprints(sharedA, shared);
    assert.ok(!fpsA.includes(`url:${sharedUrl}`), 'Shared URL must be excluded from fingerprints');

    let marks: Record<string, TrackingStatus> = {};
    let markFps: Record<string, TrackingStatus> = {};
    ({ marks, markFps } = applyMarkChange(marks, markFps, [job1, sharedA, sharedB], ['old-1', 'shared-a'], 'skipped'));

    // Simulate new scan where job1 gets a brand new ID matching by role_key & normalized URL
    const job1Rescanned = scorer.score(makeJob({
      id: 'new-999',
      alt_ids: ['old-1'],
      company: 'Experian',
      title: 'Senior Credit Risk Manager',
      apply_url: 'https://boards.greenhouse.io/experian/jobs/unique-1?utm_source=new',
      sources: [{ platform: 'greenhouse', url: 'https://boards.greenhouse.io/experian/jobs/unique-1?utm_source=new', via: ['ats'] }],
    }));

    const synced = syncMarksWithJobs(marks, markFps, [job1Rescanned, sharedA, sharedB]);
    assert.equal(synced.marks['new-999'], 'skipped', 'Rescanned job with changed ID must remain skipped');
    assert.equal(synced.marks['shared-a'], 'skipped');
    assert.equal(synced.marks['shared-b'], undefined, 'Shared-URL neighbor must NOT be cross-contaminated');

    // Resetting job1Rescanned to 'new' must clear id, alt_ids, and all fingerprints from both maps
    const reset = applyMarkChange(synced.marks, synced.markFps, [job1Rescanned, sharedA, sharedB], ['new-999'], 'new');
    assert.equal(reset.marks['new-999'], undefined);
    assert.equal(reset.marks['old-1'], undefined);
    assert.equal(reset.markFps[`role:${job1Rescanned.role_key}`], undefined);
    assert.equal(reset.markFps['url:https://boards.greenhouse.io/experian/jobs/unique-1'], undefined);
    assert.equal(reset.marks['shared-a'], 'skipped', 'Other skipped jobs remain untouched');
  });
});

describe('v6.0 Reachability, HTML Boundary Separation & Remote Phrasing', () => {
  const scorer = new RemoteCreditRiskScorer(DEFAULT_SCORING_CONFIG, EMPLOYERS, VERTICALS);

  it('decodes HTML entities in titles and descriptions so Data &amp; Analytics qualifies', () => {
    assert.equal(decodeHtmlEntities('Director, Data &amp; Analytics &#8211; Remote'), 'Director, Data & Analytics \u2013 Remote');
    const dirJob = scorer.score(
      makeJob({
        title: 'Director, Data &amp; Analytics',
        location: 'Remote · Worldwide',
        is_remote_flag: false,
        description:
          'Lead global analytics and BI dashboards across SQL, Python, Power BI, and AWS. This role is permanently remote anywhere in the world.',
      })
    );
    assert.equal(dirJob.title, 'Director, Data & Analytics');
    assert.equal(dirJob.excluded, null);
    assert.equal(dirJob.is_remote, true);
    assert.equal(dirJob.remote_type, 'remote_global');
  });

  it('separates adjacent HTML block tags so word boundaries on AWS, SQL, Python, and 100% Remote survive', () => {
    const html = '<p>Preferred Qualifications</p><p>AWS Certified</p><ul><li>SQL</li><li>Python</li><li>SAS</li></ul><div>Location</div><div>100% Remote</div>';
    const spaced = separateHtmlBlockTags(html).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    assert.ok(/\baws\b/i.test(spaced), `Expected AWS boundary in: ${spaced}`);
    assert.ok(/\bsql\b/i.test(spaced), `Expected SQL boundary in: ${spaced}`);
    assert.ok(/\bpython\b/i.test(spaced), `Expected Python boundary in: ${spaced}`);
    assert.ok(/\bsas\b/i.test(spaced), `Expected SAS boundary in: ${spaced}`);
    assert.ok(/\b100%\s*remote\b/i.test(spaced), `Expected 100% Remote boundary in: ${spaced}`);
  });

  it('recognizes unambiguous remote phrasing (Home based - Worldwide, working remotely, distributed team) while keeping strict disqualifiers', () => {
    const homeBased = scorer.score(
      makeJob({
        title: 'Senior Data Engineer',
        location: 'Home based - Worldwide',
        is_remote_flag: false,
        description: 'Build cloud ETL pipelines using Python, SQL, and AWS. 8+ years experience.',
      })
    );
    assert.equal(homeBased.is_remote, true);
    assert.equal(homeBased.remote_type, 'remote_global');
    assert.equal(homeBased.excluded, null);

    const distTeam = scorer.score(
      makeJob({
        title: 'Senior PowerBI Developer',
        location: 'India',
        is_remote_flag: false,
        description:
          'Ability to work independently in a remote, globally distributed team. Build Power BI dashboards, SQL queries, and Python automation. 8+ years experience.',
      })
    );
    assert.equal(distTeam.is_remote, true);
    assert.equal(distTeam.remote_type, 'remote_india');
    assert.equal(distTeam.excluded, null);

    const stillHybrid = scorer.score(
      makeJob({
        title: 'Senior Data Engineer',
        location: 'Home based - Worldwide',
        is_remote_flag: false,
        description: 'This is a hybrid role requiring 2 days a week in the office. Python, SQL, AWS.',
      })
    );
    assert.equal(stillHybrid.is_remote, false);
    assert.equal(stillHybrid.excluded, 'non_remote');
  });

  it('rescues genuine senior analytics, DS, data eng, and credit roles while preserving exclusions', () => {
    const cases = [
      { title: 'Sr. Product Analyst', desc: 'Remote India product analytics role using SQL, Python, and A/B testing experimentation. 8+ years experience.' },
      { title: 'Data / Financial Analyst', desc: 'Remote Worldwide financial analytics using SQL, Excel, and Power BI dashboards. 8+ years experience.' },
      { title: 'Fabric Data Engineer', desc: 'Remote India Microsoft Fabric, Azure Data Factory, SQL, Python, and Power BI pipelines. 8+ years experience.' },
      { title: 'Head of Data Science', desc: 'Remote India leadership role driving predictive modeling, SQL, Python, and AWS ML pipelines.' },
      { title: 'Credit Officer', desc: 'Remote India wholesale credit risk underwriting, IFRS 9, SQL, and Excel portfolio monitoring. 8+ years experience.' },
    ];
    for (const tc of cases) {
      const scored = scorer.score(makeJob({ title: tc.title, location: 'Remote · India', description: tc.desc }));
      assert.equal(scored.excluded, null, `Expected ${tc.title} to qualify, got excluded=${scored.excluded}`);
    }
  });

  it('verifies v6.0 expanded catalog, ATS feeds, remote board shards, skill queries & direct URLs', () => {
    assert.ok(EMPLOYERS.length >= 500, `Expected >= 500 employers, got ${EMPLOYERS.length}`);
    assert.ok(EMPLOYERS.filter((e) => Boolean(e.ats)).length >= 210, 'Expected >= 210 live ATS feeds');
    assert.ok(REMOTE_BOARD_SOURCES.length >= 18, `Expected >= 18 remote boards, got ${REMOTE_BOARD_SOURCES.length}`);
    assert.ok(SKILL_QUERIES.length >= 90, `Expected >= 90 consolidated skill queries, got ${SKILL_QUERIES.length}`);
    for (const expected of ['himalayas_india', 'himalayas_worldwide', 'remotefirstjobs', 'fourdayweek'] as const) {
      assert.ok(REMOTE_BOARD_SOURCES.some((s) => s.id === expected), `Missing board: ${expected}`);
    }
    assert.equal(isDirectJobUrl('https://4dayweek.io/remote-job/senior-data-engineer-at-acme-12345'), true);
    assert.equal(isDirectJobUrl('https://remotefirstjobs.com/companies/acme/jobs/senior-data-analyst-906159'), true);
  });
});

describe('v7.0 Remote Precision, Unicode Bold Normalization & Workable API', () => {
  const scorer = new RemoteCreditRiskScorer(DEFAULT_SCORING_CONFIG, EMPLOYERS, VERTICALS);

  it('normalizes Unicode Mathematical Bold/Italic text so tool and remote signals match, while still rejecting bold Hybrid', () => {
    const boldRemote = scorer.score(
      makeJob({
        title: '𝐇𝐞𝐚𝐝 𝐨𝐟 𝐃𝐚𝐭𝐚 𝐒𝐜𝐢𝐞𝐧𝐜𝐞',
        location: 'India',
        is_remote_flag: false,
        description:
          'Lead enterprise analytics and ML pipelines using 𝐒𝐐𝐋, 𝐏𝐲𝐭𝐡𝐨𝐧, and 𝐀𝐖𝐒. This is a 𝟏𝟎𝟎% 𝐑𝐞𝐦𝐨𝐭𝐞 position with 8+ years experience.',
      })
    );
    assert.equal(boldRemote.title, 'Head of Data Science');
    assert.equal(boldRemote.is_remote, true);
    assert.equal(boldRemote.remote_type, 'remote_india');
    assert.equal(boldRemote.excluded, null);
    assert.ok(boldRemote.matched.priority_tools.includes('SQL'));
    assert.ok(boldRemote.matched.priority_tools.includes('Python'));
    assert.ok(boldRemote.matched.priority_tools.includes('AWS'));

    const boldHybrid = scorer.score(
      makeJob({
        title: 'Senior Data Engineer',
        location: 'Remote · India',
        is_remote_flag: true,
        description: 'Build data pipelines in Python and SQL. 𝐇𝐲𝐛𝐫𝐢𝐝 𝐰𝐨𝐫𝐤 requiring 2 days in office per week.',
      })
    );
    assert.equal(boldHybrid.is_remote, false);
    assert.equal(boldHybrid.excluded, 'non_remote');
  });

  it('validates Workable direct job apply URLs and rejects generic Workable pages', () => {
    assert.equal(
      isDirectJobUrl('https://jobs.workable.com/view/phgkboNQMktUS2w3bWB2bB/remote-valuation-analyst-in-new-delhi-at-world-business-lenders'),
      true
    );
    assert.equal(isDirectJobUrl('https://jobs.workable.com/'), false);
    assert.equal(isDirectJobUrl('https://jobs.workable.com/api/v1/jobs'), false);
  });

  it('rescues genuine remote India/Global roles while keeping engineering & US-only exclusions intact', () => {
    const cases = [
      {
        title: 'Senior Statistical Programmer',
        company: 'Acme BioAnalytics',
        desc: 'Remote India statistical programming role using SAS, PROC SQL, and Python. 8+ years experience.',
      },
      {
        title: 'Senior Python Engineer (PySpark & Azure)',
        company: 'BairesDev',
        desc: '100% remote worldwide role building PySpark, SQL, and Python data pipelines. 8+ years experience.',
      },
      {
        title: 'Data Scientist II',
        company: 'Wikimedia Foundation',
        desc: 'Remote worldwide data science role analyzing metrics and experimentation using SQL, Python, and Excel.',
      },
      {
        title: 'Expert Opportunity - Model Risk Manager',
        company: 'Begun',
        desc: 'Remote India model risk management and independent credit model validation role. 8+ years experience.',
      },
      {
        title: 'RevTech Data Lead',
        company: 'Acme SaaS',
        desc: 'Remote India revenue operations analytics, Power BI dashboards, SQL, and Python reporting. 8+ years experience.',
      },
    ];
    for (const tc of cases) {
      const scored = scorer.score(
        makeJob({ title: tc.title, company: tc.company, location: 'Remote · India', description: tc.desc })
      );
      assert.equal(scored.excluded, null, `Expected ${tc.title} (${tc.company}) to qualify, got excluded=${scored.excluded}`);
    }

    const javaRisk = scorer.score(makeJob({ title: 'Senior Java Software Engineer - Risk Platform' }));
    assert.equal(javaRisk.excluded, 'engineering');

    const usWorkable = scorer.score(
      makeJob({
        title: 'Senior Data Engineer',
        company: 'Northramp LLC',
        location: 'Remote · United States',
        apply_url: 'https://jobs.workable.com/view/abc123/remote-senior-data-engineer',
        sources: [{ platform: 'workable', job_id: 'abc123', url: 'https://jobs.workable.com/view/abc123/remote-senior-data-engineer', via: ['board:workable_global'] }],
        description: 'Remote US data engineering role using Python, SQL, and AWS.',
      })
    );
    assert.equal(usWorkable.excluded, 'geo_restricted');
  });

  it('verifies v7.0 catalog, ATS feeds, Workable boards & explicit-remote query counts', () => {
    assert.ok(EMPLOYERS.length >= 520, `Expected >= 520 employers, got ${EMPLOYERS.length}`);
    assert.ok(EMPLOYERS.filter((e) => Boolean(e.ats)).length >= 225, 'Expected >= 225 live ATS feeds');
    assert.ok(REMOTE_BOARD_SOURCES.length >= 21, `Expected >= 21 remote boards, got ${REMOTE_BOARD_SOURCES.length}`);
    assert.ok(REMOTE_BOARD_SOURCES.some((s) => s.id === 'workable_india'), 'Missing workable_india');
    assert.ok(REMOTE_BOARD_SOURCES.some((s) => s.id === 'workable_global'), 'Missing workable_global');
    assert.ok(REMOTE_BOARD_SOURCES.some((s) => s.id === 'workable_analytics'), 'Missing workable_analytics');
    assert.ok(SKILL_QUERIES.length >= 90, `Expected >= 90 consolidated explicit-remote skill queries, got ${SKILL_QUERIES.length}`);
    const deepOffsets = SKILL_QUERIES.filter((q) => (q.start_offset ?? 0) >= 80).length;
    assert.ok(deepOffsets >= 3, `Expected >= 3 deep-offset LinkedIn queries, got ${deepOffsets}`);
    const slots = new Set(SKILL_QUERIES.map((q) => q.batch_slot).filter(Boolean));
    assert.equal(slots.size, 16, `Expected all 16 batch_slot values covered, got ${slots.size}`);
  });

  it('blocks foreign location leaks even when title mentions Global/APAC/Worldwide and collapses YC company cohorts', () => {
    const geoLeaks = [
      { title: 'Manager, Global Web Ecosystem - Web Analytics Lead (Remote)', location: 'Washington, DC' },
      { title: 'Data & AI Engineer | Bulgaria · 100% remote', location: 'Bulgaria' },
      { title: 'Lead Auditor Data Analytics (100% Virtual/Remote)', location: 'Erie-Meadville Area' },
      { title: 'Chief Risk Officer, APAC', location: 'Australia' },
      { title: 'Financial Data Engineer, Stock & AI Data(APAC - Remote)', location: 'Singapore' },
      { title: 'Member of Technical Staff, Data Engineering – Remote (Worldwide)', location: 'Karāchi, Sindh, Pakistan' },
    ];
    for (const tc of geoLeaks) {
      const scored = scorer.score(
        makeJob({
          title: tc.title,
          company: 'ForeignCo',
          location: tc.location,
          is_remote_flag: true,
          description: 'Remote analytics and data engineering role using SQL, Python, Power BI, and AWS. 8+ years experience.',
        })
      );
      assert.equal(scored.excluded, 'geo_restricted', `Expected geo_restricted for "${tc.title}" (${tc.location}), got ${scored.excluded}`);
    }

    assert.equal(normCompany('Weekday AI (YC W21)'), normCompany('Weekday AI'));

    const headCredit = scorer.score(
      makeJob({
        title: 'Expert Opportunity - Head of Credit Risk',
        company: 'Begun',
        location: 'Remote · India',
        is_remote_flag: true,
        description: 'Remote India leadership role overseeing credit risk policy and model governance with Excel.',
      })
    );
    assert.equal(headCredit.excluded, null, `Expected Head of Credit Risk to qualify, got ${headCredit.excluded}`);
  });
});

describe('v9.0 Credit lane: titles, domain score, cut-off, still-open rule and queries', () => {
  const scorer = new RemoteCreditRiskScorer(DEFAULT_SCORING_CONFIG, EMPLOYERS, VERTICALS);
  const creditJd =
    'Fully remote role. Own credit policy, scorecard monitoring and delinquency tracking for the lending book. 8+ years experience in retail lending.';

  it('qualifies credit titles that used to be dropped as irrelevant or below the cut-off', () => {
    for (const title of [
      'Collections Strategy Manager',
      'Collections & Recovery Strategy Lead',
      'Loan Portfolio Manager',
      'Delinquency Management Lead',
      'Manager - Decisioning',
      'Lending Strategy Manager',
      'Underwriting Manager',
      'Mortgage Risk Lead',
    ]) {
      const r = scorer.score(makeJob({ title, company: 'Acme', description: creditJd }));
      assert.equal(r.excluded, null, `${title}: ${r.excluded} (${r.score?.total})`);
      assert.equal(r.lane, 'credit', title);
      assert.ok(RELEVANT_TITLE_RE.test(title), `${title} must survive collection`);
    }
  });

  it('keeps loan sales, collections calling and processing roles out', () => {
    for (const title of ['Loan Officer', 'Collections Executive', 'Loan Processing Associate', 'Home Loan Sales Manager', 'Debt Collector']) {
      assert.ok(scorer.score(makeJob({ title, description: creditJd })).excluded, title);
    }
  });

  it('rejects remote roles that require US work eligibility, but not ones located in India', () => {
    const description = `${creditJd} All persons hired will be required to verify identity and eligibility to work in the United States.`;
    const at = (location: string) => scorer.score(makeJob({ title: 'Underwriting Manager', location, description })).excluded;
    assert.equal(at('Remote'), 'geo_restricted');
    assert.equal(at('Remote · India'), null);
  });

  it('uses the JD to place ambiguous titles and never treats other risk types as credit', () => {
    assert.equal(creditTitleKind('Risk Analytics Manager'), 'possible');
    assert.equal(resolveLane('Risk Analytics Manager', 0), 'data');
    assert.equal(resolveLane('Risk Analytics Manager', 2), 'credit');
    for (const t of ['Fraud Risk Analyst', 'Cyber Risk Manager', 'Carbon Credits Analyst', 'Credit Control Lead', 'Senior Data Engineer']) {
      assert.equal(resolveLane(t, 9), 'data', t);
    }
  });

  it('gives credit roles domain points for credit terms only', () => {
    const dataWords = 'Fully remote role. Power BI dashboards, KPI reporting, ETL, data warehouse, Databricks, A/B testing and data governance across teams and regions.';
    const credit = scorer.score(makeJob({ title: 'Credit Risk Manager', description: dataWords }));
    assert.deepEqual(credit.matched.credit, ['Credit risk']); // From the title
    assert.ok(credit.score!.domain <= 6, `data wording earned ${credit.score!.domain}`);
    const data = scorer.score(makeJob({ title: 'Senior Data Engineer', description: dataWords }));
    assert.ok(data.score!.domain >= 10);
    const real = scorer.score(makeJob({ title: 'Credit Risk Manager', description: creditJd }));
    assert.ok(real.score!.domain >= 12);
  });

  it('applies each lane its own cut-off and always bands a qualifying credit role', () => {
    const cut = DEFAULT_SCORING_CONFIG.credit_lane!.threshold;
    assert.ok(cut < DEFAULT_SCORING_CONFIG.threshold);
    assert.equal(scorer.band(cut, 'credit'), 'Tier 3');
    assert.equal(scorer.band(cut - 1, 'credit'), null);
    assert.equal(scorer.band(cut, 'data'), null);
  });

  it('drops an older credit role nobody has confirmed open, and restores it once checked', () => {
    const now = Date.now();
    const ago = (days: number) => new Date(now - days * 24 * 3_600_000).toISOString();
    const base = { posted_at: ago(20), first_seen: ago(20), last_seen: ago(10) };
    assert.equal(scorer.score(makeJob(base), now).excluded, 'unverified_open');
    assert.equal(scorer.score(makeJob({ ...base, verified_open_at: ago(1) }), now).excluded, null);
    assert.equal(scorer.score(makeJob({ ...base, last_seen: ago(1) }), now).excluded, null);
  });

  it('lists credit roles before data roles in the digest', () => {
    const cfg = buildSiteConfig(DEFAULT_SCORING_CONFIG, true);
    const seed = buildSeedDataset(cfg);
    const data = scorer.score(makeJob({ id: 'd', title: 'Senior Data Engineer', company: 'Acme Data', description: 'SAS, SQL, Python, Excel, Power BI, AWS, ETL pipelines, dashboards, KPI reporting and data governance. 8+ years experience.' }));
    const credit = scorer.score(makeJob({ id: 'c', title: 'Lending Strategy Manager', company: 'Acme Credit', description: creditJd }));
    assert.ok(data.score!.total > credit.score!.total);
    const md = buildDigestMarkdown([data, credit], seed.status, cfg);
    assert.ok(md.indexOf('Acme Credit') > -1 && md.indexOf('Acme Credit') < md.indexOf('Acme Data'));
    assert.equal(seed.status.queries.some((q) => q.kind === 'company'), false);
  });

  it('covers priority credit queries across India, Worldwide & key hubs, spread over all 16 batches', () => {
    const cr = SKILL_QUERIES.filter((q) => q.id.startsWith('CR-'));
    assert.ok(cr.length >= 16, `Expected >= 16 CR-* queries, got ${cr.length}`);
    assert.equal(new Set(cr.map((q) => q.batch_slot)).size, 16);
    for (const loc of ['India', 'Worldwide', 'Mumbai', 'Bengaluru', 'Hyderabad', 'Pune', 'Gurugram']) {
      assert.ok(cr.some((q) => q.location.startsWith(loc)), `Missing CR-* query for ${loc}`);
    }
  });
});

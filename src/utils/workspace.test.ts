import test from 'node:test';
import assert from 'node:assert/strict';
import type { ScoredJobRecord } from '../scanner/types';
import {
  extractHighlightTerms,
  matchesParsedQuery,
  parseSearchQuery,
  splitHighlightSegments,
} from './searchQuery';
import { summarizeRoles } from './summary';
import { extractJdSignals, extractUpfrontCardInfo, findSimilarRoles } from './jdSignals';
import {
  createDefaultWorkspaceState,
  isJobMuted,
  normalizeCompanyMuteKey,
  normalizeWorkspaceState,
  recordActivity,
  stableRoleKey,
} from './workspaceStore';

function sampleJob(overrides: Partial<ScoredJobRecord> = {}): ScoredJobRecord {
  return {
    id: 'job-1',
    role_key: 'transunion|portfolio risk lead',
    alt_ids: [],
    title: 'Portfolio Risk Lead',
    company: 'TransUnion',
    location: 'Remote · Bengaluru, India',
    locations: ['Remote · Bengaluru, India', 'Remote · Mumbai, India'],
    cities: ['Bengaluru, India', 'Mumbai, India'],
    original_posted_at: '2026-12-26T00:00:00.000Z',
    reposted: false,
    first_seen: '2026-12-26T00:00:00.000Z',
    last_seen: '2026-12-26T01:00:00.000Z',
    posted_at: '2026-12-26T00:00:00.000Z',
    platforms: ['greenhouse', 'linkedin'],
    sources: [],
    employer_id: 'tu',
    category: 'F',
    tier: 'F1',
    remote_type: 'remote_india',
    remote_label: 'Remote · India',
    is_remote: true,
    primary_vertical: 'portfolio_strategy',
    verticals: ['portfolio_strategy', 'retail_consumer'],
    description: 'Drive IFRS 9 and retail scorecard analytics with SAS, SQL, and Python.',
    excerpt: 'Drive IFRS 9 and retail scorecard analytics with SAS, SQL, and Python.',
    score: null,
    matched: {
      priority_tools: ['SAS', 'SQL', 'Python'],
      secondary_tools: ['Spark'],
      core: ['IFRS 9', 'Scorecard'],
      techniques: ['Vintage'],
    },
    excluded: null,
    band: 'Tier 1',
    ...overrides,
  };
}

test('Batch 1: parseSearchQuery supports boolean, negative, exact phrase, field qualifiers & regex', () => {
  const item = { job: sampleJob(), liveTotal: 90, liveBand: 'Tier 1', ageHours: 12 };

  assert.equal(matchesParsedQuery(item, parseSearchQuery('company:TransUnion -Experian')), true);
  assert.equal(matchesParsedQuery(item, parseSearchQuery('company:TransUnion -Portfolio')), false);
  assert.equal(matchesParsedQuery(item, parseSearchQuery('"portfolio risk" tool:SAS score:>=85 age:<=24')), true);
  assert.equal(matchesParsedQuery(item, parseSearchQuery('score:>=95')), false);
  assert.equal(matchesParsedQuery(item, parseSearchQuery('age:<10')), false);
  assert.equal(matchesParsedQuery(item, parseSearchQuery('city:Mumbai OR city:Delhi')), true);
  assert.equal(matchesParsedQuery(item, parseSearchQuery('company:FICO OR company:Experian')), false);
  assert.equal(matchesParsedQuery(item, parseSearchQuery('/ifrs\\s*9/i')), true);
  assert.equal(matchesParsedQuery(item, parseSearchQuery('tag:Referral'), { tags: ['Referral'] }), true);
  assert.equal(matchesParsedQuery(item, parseSearchQuery('tag:Referral'), { tags: [] }), false);

  const badRx = parseSearchQuery('/[unclosed/');
  assert.ok(badRx.invalidRegex, 'Invalid regex must be flagged without throwing');
});

test('Batch 1: highlight extraction & splitting exclude negated and numeric clauses', () => {
  const parsed = parseSearchQuery('TransUnion "Risk Lead" -Experian score:>=80');
  const terms = extractHighlightTerms(parsed);
  assert.deepEqual(terms.map((t) => t.toLowerCase()), ['transunion', 'risk lead']);

  const segs = splitHighlightSegments('Senior Portfolio Risk Lead at TransUnion', terms);
  const hits = segs.filter((s) => s.hit).map((s) => s.text);
  assert.deepEqual(hits, ['Risk Lead', 'TransUnion']);
});

test('Batch 1: workspace normalization, mute blocklist & activity logging', () => {
  const normalized = normalizeWorkspaceState({
    mutedCompanies: ['experian', 'experian'],
    mutedKeywords: ['intern'],
    pinnedRoleKeys: ['a|b'],
    notes: { 'a|b': { text: 'Strong match', updatedAt: '2026-12-26T00:00:00Z' } },
    tags: { 'a|b': ['Referral', 'Referral'] },
  });
  assert.deepEqual(normalized.mutedCompanies, ['experian']);
  assert.deepEqual(normalized.tags['a|b'], ['Referral']);
  assert.equal(normalized.viewPrefs.layout, 'table');

  const key = normalizeCompanyMuteKey('Experian');
  assert.equal(isJobMuted(sampleJob({ company: 'Experian' }), [key], []), true);
  assert.equal(isJobMuted(sampleJob({ title: 'Analytics Intern' }), [], ['intern']), true);
  assert.equal(isJobMuted(sampleJob(), [key], ['intern']), false);

  const st = recordActivity(createDefaultWorkspaceState(), 'skip', 'Skipped Portfolio Risk Lead', {
    jobId: 'job-1',
    roleKey: stableRoleKey(sampleJob()),
  });
  assert.equal(st.activityLog.length, 1);
  assert.equal(st.activityLog[0].kind, 'skip');
});

test('Batch 3: extractJdSignals parses comp, experience, contract & timezone', () => {
  const sigIn = extractJdSignals(
    sampleJob({
      description: 'Full-time role requiring 8+ years experience. Compensation: ₹28-36 LPA. Work IST hours.',
      excerpt: 'Full-time role requiring 8+ years experience.',
    })
  );
  assert.equal(sigIn.currency, 'INR');
  assert.ok(sigIn.compensation && sigIn.compensation.includes('28'));
  assert.equal(sigIn.experience, '8+ yrs');
  assert.equal(sigIn.employmentType, 'Full-time');
  assert.equal(sigIn.timezoneHint, 'IST');

  const sigUs = extractJdSignals(
    sampleJob({
      description: 'Contract position offering $120k-$150k / yr for 6-9 years of SQL and Python experience with US overlap.',
      excerpt: '',
    })
  );
  assert.equal(sigUs.currency, 'USD');
  assert.equal(sigUs.experience, '6–9 yrs');
  assert.equal(sigUs.employmentType, 'Contract');
  assert.equal(sigUs.timezoneHint, 'US overlap');
});

test('Batch 3: findSimilarRoles ranks overlapping tool & vertical roles highest', () => {
  const target = sampleJob({ id: 'a', role_key: 'a|lead', score: { total: 90 } as ScoredJobRecord['score'] });
  const close = sampleJob({
    id: 'b',
    role_key: 'b|lead',
    matched: { priority_tools: ['SAS', 'SQL', 'Python'], secondary_tools: [], core: ['IFRS 9'], techniques: ['Vintage'] },
    score: { total: 86 } as ScoredJobRecord['score'],
  });
  const far = sampleJob({
    id: 'c',
    role_key: 'c|eng',
    primary_vertical: 'data_engineering',
    verticals: ['data_engineering'],
    remote_type: 'remote_global',
    matched: { priority_tools: ['AWS'], secondary_tools: [], core: ['ETL'], techniques: [] },
    score: { total: 60 } as ScoredJobRecord['score'],
  });
  const sims = findSimilarRoles(target, [target, far, close], 3);
  assert.equal(sims[0].job.id, 'b');
  assert.ok(sims[0].similarityPct > 60);
});

test('Upfront cards: extractUpfrontCardInfo extracts seniority, experience, freshness & skill fit gaps', () => {
  const job = sampleJob({
    title: 'Data Platform Engineer - Assistant Vice President',
    description: '7+ years experience with Python, SQL, Snowflake, Databricks, Java, and Scala.',
    platforms: ['linkedin', 'greenhouse'],
    precision: 'hour',
    applicants_n: 143,
  });
  const info = extractUpfrontCardInfo(job, ['SAS', 'SQL', 'Python', 'Snowflake', 'Databricks'], 12, 'Tier 1');
  assert.equal(info.seniorityBadge, 'AVP');
  assert.equal(info.experienceBadge, '7+ yrs');
  assert.equal(info.freshness.kind, 'verified');
  assert.equal(info.freshness.label, 'Verified fresh');
  assert.equal(info.tierShort, 'T1');
  assert.equal(info.applicantsLabel, '143 applicants');
  assert.ok(info.matchedSkills.includes('Python'));
  assert.ok(info.matchedSkills.includes('Snowflake'));
  assert.ok(info.missingSkills.includes('Java'));
  assert.ok(info.missingSkills.includes('Scala'));

  // Single-source day-precision role shows Fresh · one source
  const single = extractUpfrontCardInfo(
    sampleJob({
      title: 'Associate Director, Risk Analytics',
      description: '8-12 years experience with Python, SQL, Power BI, and MATLAB.',
      platforms: ['greenhouse'],
      sources: [{ platform: 'greenhouse', url: 'https://x.com/1', via: ['ats'] }],
      precision: 'day',
    }),
    ['Python', 'SQL', 'Power BI'],
    40,
    'Tier 2'
  );
  assert.equal(single.seniorityBadge, 'Associate Director');
  assert.equal(single.experienceBadge, '8–12 yrs');
  assert.equal(single.freshness.kind, 'one_source');
  assert.equal(extractUpfrontCardInfo(sampleJob({ reposted: false }), [], 400, 'Tier 2').freshness.label, 'Older posting');
  assert.equal(single.missingSkills.includes('MATLAB'), true);
});

test('summary card counts fresh, verified, tier and employer figures', () => {
  const role = (ageHours: number | null, liveBand: string, over: Partial<ScoredJobRecord> = {}) => ({
    job: sampleJob({ platforms: ['linkedin'], employer_id: null, ...over }),
    ageHours,
    liveBand,
  });
  assert.deepEqual(
    summarizeRoles([
      role(5, 'Tier 1', { employer_id: 'tu' }),
      role(20, 'Tier 2'),
      role(29, 'Tier 2', { platforms: ['linkedin', 'oracle'], employer_id: 'tu' }),
      role(60, 'Tier 3', { employer_id: 'mashreq' }),
      role(2, 'Tier 2', { reposted: true, employer_id: 'fico' }),
      role(200, 'Tier 1', { employer_id: 'experian' }),
      role(null, 'Tier 3'),
    ]),
    { fresh: 3, recent: 4, verifiedFresh: 2, tier1: 2, tier2: 3, employersHiring: 2 }
  );
});

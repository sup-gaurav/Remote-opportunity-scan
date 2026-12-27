import type { PriorityToolKey, ScoredJobRecord } from '../scanner/types';

export interface JdSignals {
  compensation: string | null;
  currency: 'INR' | 'USD' | 'GBP' | 'EUR' | null;
  experience: string | null;
  employmentType: string | null;
  timezoneHint: string | null;
  wordCount: number;
  readMinutes: number;
}

const COMP_PATTERNS: Array<{ rx: RegExp; currency: JdSignals['currency'] }> = [
  // INR / LPA / Lakhs
  { rx: /(?:₹|INR\s*)\s*[\d,.]+\s*(?:[-–—to]+\s*(?:₹|INR\s*)?[\d,.]+\s*)?(?:LPA|lakhs?|lacs?|cr|crores?)/i, currency: 'INR' },
  { rx: /\b\d{1,3}(?:\.\d+)?\s*(?:[-–—to]+\s*\d{1,3}(?:\.\d+)?\s*)?(?:LPA|Lakhs?\s*(?:per\s*annum|p\.?a\.?)?)\b/i, currency: 'INR' },
  { rx: /(?:₹|INR\s*)\s*\d[\d,]*(?:\s*[-–—to]+\s*(?:₹|INR\s*)?\d[\d,]*)?\s*(?:\/\s*(?:mo|month|hr|hour|yr|year))?/i, currency: 'INR' },
  // USD
  { rx: /(?:\$|USD\s*)\s*\d{2,3}(?:,\d{3}|\.\d+)?\s*[kK]?(?:\s*[-–—to]+\s*(?:\$|USD\s*)?\d{2,3}(?:,\d{3}|\.\d+)?\s*[kK]?)?(?:\s*(?:\/\s*(?:yr|year|hr|hour|mo|month)|per\s+(?:year|hour|month)))?/i, currency: 'USD' },
  // GBP
  { rx: /(?:£|GBP\s*)\s*\d{2,3}(?:,\d{3}|\.\d+)?\s*[kK]?(?:\s*[-–—to]+\s*(?:£|GBP\s*)?\d{2,3}(?:,\d{3}|\.\d+)?\s*[kK]?)?/i, currency: 'GBP' },
  // EUR
  { rx: /(?:€|EUR\s*)\s*\d{2,3}(?:,\d{3}|\.\d+)?\s*[kK]?(?:\s*[-–—to]+\s*(?:€|EUR\s*)?\d{2,3}(?:,\d{3}|\.\d+)?\s*[kK]?)?/i, currency: 'EUR' },
];

export function extractJdSignals(
  job: Pick<ScoredJobRecord, 'title' | 'description' | 'excerpt' | 'employment_type'>
): JdSignals {
  const fullText = `${job.title || ''}\n${job.description || ''}\n${job.excerpt || ''}`.trim();
  const body = (job.description || job.excerpt || '').trim();
  const words = body ? body.split(/\s+/).filter(Boolean).length : 0;
  const readMinutes = words > 0 ? Math.max(1, Math.round(words / 220)) : 0;

  let compensation: string | null = null;
  let currency: JdSignals['currency'] = null;
  for (const { rx, currency: cur } of COMP_PATTERNS) {
    const m = rx.exec(fullText);
    if (m && m[0]) {
      const cleaned = m[0].replace(/\s+/g, ' ').trim();
      // Guard against bare tiny numbers
      if (/\d/.test(cleaned) && cleaned.length >= 3) {
        compensation = cleaned.slice(0, 42);
        currency = cur;
        break;
      }
    }
  }

  let experience: string | null = null;
  const expRange = /(\d{1,2})\s*(?:[-–—to]+)\s*(\d{1,2})\s*\+?\s*(?:years?|yrs?)(?:\s+of)?(?:\s+experience)?/i.exec(fullText);
  if (expRange) {
    experience = `${expRange[1]}–${expRange[2]} yrs`;
  } else {
    const expPlus = /(\d{1,2})\s*\+\s*(?:years?|yrs?)/i.exec(fullText);
    if (expPlus) {
      experience = `${expPlus[1]}+ yrs`;
    } else {
      const expMin = /(?:minimum|at\s+least)\s*(\d{1,2})\s*(?:years?|yrs?)/i.exec(fullText);
      if (expMin) experience = `${expMin[1]}+ yrs`;
    }
  }

  let employmentType: string | null = null;
  const empSource = `${job.employment_type || ''} ${fullText}`;
  if (/\b(?:contract|contractor|c2c|freelance|consultant\s+basis)\b/i.test(empSource)) {
    employmentType = 'Contract';
  } else if (/\bpart[\s-]?time\b/i.test(empSource)) {
    employmentType = 'Part-time';
  } else if (/\bfull[\s-]?time\b/i.test(empSource)) {
    employmentType = 'Full-time';
  }

  let timezoneHint: string | null = null;
  if (/\b(?:IST|India\s+Standard\s+Time|India\s+hours)\b/i.test(fullText)) {
    timezoneHint = 'IST';
  } else if (/\b(?:EST|PST|CST|US\s+(?:hours|overlap|time\s*zone)|ET\s+overlap)\b/i.test(fullText)) {
    timezoneHint = 'US overlap';
  } else if (/\b(?:GMT|BST|CET|UK\s+(?:hours|overlap)|EU\s+(?:hours|overlap))\b/i.test(fullText)) {
    timezoneHint = 'UK/EU overlap';
  } else if (/\b(?:async|flexible\s+hours|any\s+time\s*zone)\b/i.test(fullText)) {
    timezoneHint = 'Async / Flexible';
  }

  return {
    compensation,
    currency,
    experience,
    employmentType,
    timezoneHint,
    wordCount: words,
    readMinutes,
  };
}

export interface SimilarRoleMatch {
  job: ScoredJobRecord;
  similarityPct: number;
  sharedTools: PriorityToolKey[];
  sharedVerticals: number;
}

function jaccard(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 0;
  const sa = new Set(a.map((x) => x.toLowerCase()));
  const sb = new Set(b.map((x) => x.toLowerCase()));
  let inter = 0;
  for (const x of sa) {
    if (sb.has(x)) inter += 1;
  }
  const union = sa.size + sb.size - inter;
  return union === 0 ? 0 : inter / union;
}

export function findSimilarRoles(
  target: ScoredJobRecord,
  candidates: ScoredJobRecord[],
  limit = 5
): SimilarRoleMatch[] {
  const targetTools = target.matched.priority_tools || [];
  const targetVerts = target.verticals || [target.primary_vertical];
  const targetDomain = [...(target.matched.core || []), ...(target.matched.techniques || [])];
  const targetScore = target.score?.total ?? 0;

  const matches: SimilarRoleMatch[] = [];
  for (const cand of candidates) {
    if (cand.id === target.id || cand.closed || cand.excluded) continue;
    if (target.role_key && cand.role_key === target.role_key) continue;

    const candTools = cand.matched.priority_tools || [];
    const candVerts = cand.verticals || [cand.primary_vertical];
    const candDomain = [...(cand.matched.core || []), ...(cand.matched.techniques || [])];
    const candScore = cand.score?.total ?? 0;

    const toolSim = jaccard(targetTools, candTools);
    const vertSim = jaccard(targetVerts, candVerts);
    const domSim = jaccard(targetDomain, candDomain);
    const scopeSim = target.remote_type === cand.remote_type ? 1 : 0;
    const scoreSim = Math.max(0, 1 - Math.abs(targetScore - candScore) / 50);

    const weighted = toolSim * 0.4 + vertSim * 0.25 + domSim * 0.2 + scopeSim * 0.1 + scoreSim * 0.05;
    const pct = Math.round(weighted * 100);
    if (pct < 20) continue;

    const sharedTools = targetTools.filter((t) => candTools.includes(t));
    const sharedVerticals = targetVerts.filter((v) => candVerts.includes(v)).length;
    matches.push({ job: cand, similarityPct: pct, sharedTools, sharedVerticals });
  }

  return matches
    .sort((a, b) => b.similarityPct - a.similarityPct || (b.job.score?.total ?? 0) - (a.job.score?.total ?? 0))
    .slice(0, limit);
}

export interface ProfileSkillCatalogGroup {
  group: string;
  skills: string[];
}

export const PROFILE_SKILL_CATALOG: ProfileSkillCatalogGroup[] = [
  {
    group: 'Core Analytics & Risk',
    skills: [
      'SAS',
      'SQL',
      'Python',
      'Excel',
      'Power BI',
      'AWS',
      'Tableau',
      'Snowflake',
      'Databricks',
      'Spark',
      'Alteryx',
      'Dashboarding',
      'dbt',
      'Airflow',
      'Azure',
      'GCP',
      'BigQuery',
      'Looker',
      'IFRS 9',
      'Scorecards',
    ],
  },
  {
    group: 'Engineering / Quant Languages',
    skills: [
      'Java',
      'Scala',
      'C++',
      'C#',
      'MATLAB',
      'R',
      'Go',
      'Rust',
      'Kubernetes',
      'Kafka',
    ],
  },
];

const JD_SKILL_DETECTORS: Array<{ label: string; rx: RegExp }> = [
  { label: 'SAS', rx: /\bsas\b/i },
  { label: 'SQL', rx: /\bsql\b|\bpostgres(?:ql)?\b|\bmysql\b|\bpl\/sql\b|\bt-sql\b/i },
  { label: 'Python', rx: /\bpython\b|\bpyspark\b|\bpandas\b/i },
  { label: 'Excel', rx: /\b(?:advanced\s+)?excel\b|\bvba\b|\bpower\s*query\b/i },
  { label: 'Power BI', rx: /\bpower\s*bi\b|\bdax\b/i },
  { label: 'AWS', rx: /\baws\b|\bamazon\s+web\s+services\b|\bsagemaker\b|\bredshift\b/i },
  { label: 'Tableau', rx: /\btableau\b/i },
  { label: 'Snowflake', rx: /\bsnowflake\b/i },
  { label: 'Databricks', rx: /\bdatabricks\b/i },
  { label: 'Spark', rx: /\b(?:apache\s+)?spark\b|\bpyspark\b/i },
  { label: 'Alteryx', rx: /\balteryx\b/i },
  { label: 'Dashboarding', rx: /\bdashboard(?:s|ing)?\b|\bbi\s+report/i },
  { label: 'dbt', rx: /\bdbt\b/i },
  { label: 'Airflow', rx: /\bairflow\b/i },
  { label: 'Azure', rx: /\bazure\b/i },
  { label: 'GCP', rx: /\bgcp\b|\bgoogle\s+cloud\b/i },
  { label: 'BigQuery', rx: /\bbigquery\b/i },
  { label: 'Looker', rx: /\blooker\b/i },
  { label: 'IFRS 9', rx: /\bifrs\s*9\b|\bcecl\b/i },
  { label: 'Scorecards', rx: /\bscorecard(?:s|ing)?\b/i },
  { label: 'Java', rx: /\bjava\b(?!\s*script)/i },
  { label: 'Scala', rx: /\bscala\b/i },
  { label: 'C++', rx: /\bc\+\+/i },
  { label: 'C#', rx: /\bc#\b|\.net\b/i },
  { label: 'MATLAB', rx: /\bmatlab\b/i },
  { label: 'R', rx: /(?:^|[\s,;/()])R(?:$|[\s,;/()])|\br\s+programming\b|\brstudio\b|\brshiny\b/ },
  { label: 'Go', rx: /\bgolang\b|\bgo\s+programming\b/i },
  { label: 'Rust', rx: /\brust\s+(?:programming|developer|engineer)\b/i },
  { label: 'Kubernetes', rx: /\bkubernetes\b|\bk8s\b/i },
  { label: 'Kafka', rx: /\bkafka\b/i },
];

const SENIORITY_DETECTORS: Array<{ label: string; rx: RegExp }> = [
  { label: 'Associate Director', rx: /\bassociate\s+director\b|\bassoc\.?\s+director\b/i },
  { label: 'SVP', rx: /\bsvp\b|\bsenior\s+vice\s+president\b/i },
  { label: 'AVP', rx: /\bavp\b|\bassistant\s+vice\s+president\b/i },
  { label: 'VP', rx: /\bvp\b|\bvice\s+president\b/i },
  { label: 'Director', rx: /\bdirector\b/i },
  { label: 'Head', rx: /\bhead\s+of\b|\bhead\s*[-–]/i },
  { label: 'Principal', rx: /\bprincipal\b/i },
  { label: 'Staff', rx: /\bstaff\b/i },
  { label: 'Sr. Manager', rx: /\b(?:senior|sr\.?)\s+manager\b/i },
  { label: 'Lead', rx: /\blead\b/i },
  { label: 'Manager', rx: /\bmanager\b/i },
];

export interface UpfrontCardInfo {
  seniorityBadge: string | null;
  experienceBadge: string | null;
  compensationBadge: string | null;
  freshness: { kind: 'verified' | 'one_source' | 'older' | 'repost'; label: string };
  matchedSkills: string[];
  missingSkills: string[];
  applicantsLabel: string | null;
  tierShort: 'T1' | 'T2' | 'T3' | '—';
}

export function extractUpfrontCardInfo(
  job: ScoredJobRecord,
  userSkillProfile: string[],
  ageHours: number | null,
  liveBand: string | null = job.band
): UpfrontCardInfo {
  const sig = extractJdSignals(job);
  const fullText = `${job.title || ''}\n${job.description || ''}\n${job.excerpt || ''}`;

  let seniorityBadge: string | null = null;
  for (const det of SENIORITY_DETECTORS) {
    if (det.rx.test(job.title || '')) {
      seniorityBadge = det.label;
      break;
    }
  }
  if (!seniorityBadge && job.score?.seniority_label) {
    for (const det of SENIORITY_DETECTORS) {
      if (det.rx.test(job.score.seniority_label)) {
        seniorityBadge = det.label;
        break;
      }
    }
  }

  let freshness: UpfrontCardInfo['freshness'];
  if (job.reposted) {
    freshness = { kind: 'repost', label: 'Repost' };
  } else if (ageHours !== null && ageHours > 168) {
    // Only credit roles stay listed this long. Say whether the posting itself was checked.
    freshness = { kind: 'older', label: job.verified_open_at ? 'Checked open' : 'Older posting' };
  } else if (
    (job.sources?.length ?? 0) > 1 ||
    (job.platforms?.length ?? 0) > 1 ||
    (job.precision === 'hour' && ageHours !== null && ageHours <= 30)
  ) {
    freshness = { kind: 'verified', label: 'Verified fresh' };
  } else {
    freshness = { kind: 'one_source', label: 'Fresh · one source' };
  }

  const profileSet = new Set(userSkillProfile.map((s) => s.toLowerCase()));
  const orderedSkills: string[] = [];
  const seenSkills = new Set<string>();
  const addSkill = (label: string) => {
    const k = label.toLowerCase();
    if (seenSkills.has(k)) return;
    seenSkills.add(k);
    orderedSkills.push(label);
  };

  for (const pt of job.matched?.priority_tools || []) {
    addSkill(pt === 'Excel' && /\badvanced\s+excel\b/i.test(fullText) ? 'Excel' : pt);
  }
  for (const det of JD_SKILL_DETECTORS) {
    if (det.rx.test(fullText)) addSkill(det.label);
  }
  for (const sec of job.matched?.secondary_tools || []) {
    if (sec && sec.length <= 20) addSkill(sec);
  }

  const matchedSkills: string[] = [];
  const missingSkills: string[] = [];
  for (const skill of orderedSkills) {
    if (profileSet.has(skill.toLowerCase())) {
      matchedSkills.push(skill);
    } else {
      missingSkills.push(skill);
    }
  }

  const applicantsLabel = job.applicants_text
    ? job.applicants_text.trim()
    : job.applicants_n !== null && job.applicants_n !== undefined
      ? `${job.applicants_n} applicants`
      : null;

  const tierShort: UpfrontCardInfo['tierShort'] =
    liveBand === 'Tier 1'
      ? 'T1'
      : liveBand === 'Tier 2'
        ? 'T2'
        : liveBand === 'Tier 3'
          ? 'T3'
          : '—';

  return {
    seniorityBadge,
    experienceBadge: sig.experience,
    compensationBadge: sig.compensation,
    freshness,
    matchedSkills,
    missingSkills,
    applicantsLabel,
    tierShort,
  };
}

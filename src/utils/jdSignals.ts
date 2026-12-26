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

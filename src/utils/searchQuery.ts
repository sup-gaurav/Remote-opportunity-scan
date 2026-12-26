import type { ScoredJobRecord } from '../scanner/types';

export type ComparisonOp = '>=' | '>' | '<=' | '<' | '=';

export interface NumericClause {
  field: 'score' | 'age';
  op: ComparisonOp;
  value: number;
  negated: boolean;
}

export interface TextClause {
  field: 'any' | 'company' | 'title' | 'tool' | 'city' | 'platform' | 'tier' | 'tag' | 'vertical';
  value: string;
  regex: RegExp | null;
  negated: boolean;
}

export type QueryClause = NumericClause | TextClause;

export interface ParsedSearchQuery {
  raw: string;
  /** Disjunction (OR) of conjunctions (AND) */
  groups: QueryClause[][];
  isEmpty: boolean;
  invalidRegex: string | null;
}

export interface QueryMatchExtras {
  tags?: string[];
  note?: string;
  compFound?: boolean;
}

function tokenizeQuery(raw: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  const n = raw.length;
  while (i < n) {
    while (i < n && /\s/.test(raw[i])) i += 1;
    if (i >= n) break;

    // Regex literal (optionally prefixed with -)
    if (raw[i] === '/' || (raw[i] === '-' && raw[i + 1] === '/')) {
      const start = i;
      i += raw[i] === '-' ? 2 : 1;
      let escaped = false;
      while (i < n) {
        const ch = raw[i];
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '/') {
          i += 1;
          while (i < n && /[gimsuy]/i.test(raw[i])) i += 1;
          break;
        }
        i += 1;
      }
      tokens.push(raw.slice(start, i));
      continue;
    }

    // Quoted token, possibly with prefix like company:"JP Morgan" or -"exact phrase"
    let buf = '';
    while (i < n && !/\s/.test(raw[i])) {
      if (raw[i] === '"') {
        i += 1;
        while (i < n && raw[i] !== '"') {
          if (raw[i] === '\\' && i + 1 < n) {
            buf += raw[i + 1];
            i += 2;
          } else {
            buf += raw[i];
            i += 1;
          }
        }
        if (i < n && raw[i] === '"') i += 1;
      } else {
        buf += raw[i];
        i += 1;
      }
    }
    if (buf) tokens.push(buf);
  }
  return tokens;
}

function parseSingleToken(tok: string): { clause: QueryClause | null; invalidRegex?: string } {
  let s = tok.trim();
  if (!s) return { clause: null };
  let negated = false;
  if (s.startsWith('-') && s.length > 1) {
    negated = true;
    s = s.slice(1);
  }

  // Regex literal /pattern/flags
  if (s.startsWith('/') && s.lastIndexOf('/') > 0) {
    const lastSlash = s.lastIndexOf('/');
    const pattern = s.slice(1, lastSlash);
    const flags = s.slice(lastSlash + 1).replace(/[^ims]/g, '') + 'i';
    const uniqFlags = Array.from(new Set(flags.split(''))).join('');
    try {
      const rx = new RegExp(pattern, uniqFlags);
      return { clause: { field: 'any', value: pattern, regex: rx, negated } };
    } catch {
      return { clause: null, invalidRegex: tok };
    }
  }

  const colonIdx = s.indexOf(':');
  if (colonIdx > 0) {
    const fieldRaw = s.slice(0, colonIdx).toLowerCase();
    const rest = s.slice(colonIdx + 1).trim();

    if ((fieldRaw === 'score' || fieldRaw === 'age') && rest) {
      const m = /^(>=|<=|>|<|=)?\s*(\d+(?:\.\d+)?)$/.exec(rest);
      if (m) {
        const op = (m[1] as ComparisonOp) || (fieldRaw === 'age' ? '<=' : '>=');
        const value = Number(m[2]);
        if (Number.isFinite(value)) {
          return { clause: { field: fieldRaw, op, value, negated } };
        }
      }
    }

    const fieldMap: Record<string, TextClause['field']> = {
      company: 'company',
      co: 'company',
      employer: 'company',
      title: 'title',
      role: 'title',
      tool: 'tool',
      skill: 'tool',
      city: 'city',
      loc: 'city',
      location: 'city',
      platform: 'platform',
      source: 'platform',
      src: 'platform',
      tier: 'tier',
      tag: 'tag',
      vertical: 'vertical',
      vert: 'vertical',
    };
    const mapped = fieldMap[fieldRaw];
    if (mapped && rest) {
      return { clause: { field: mapped, value: rest.toLowerCase(), regex: null, negated } };
    }
  }

  return { clause: { field: 'any', value: s.toLowerCase(), regex: null, negated } };
}

export function parseSearchQuery(raw: string): ParsedSearchQuery {
  const trimmed = (raw || '').trim();
  if (!trimmed) {
    return { raw: '', groups: [], isEmpty: true, invalidRegex: null };
  }
  const tokens = tokenizeQuery(trimmed);
  const groups: QueryClause[][] = [];
  let current: QueryClause[] = [];
  let invalidRegex: string | null = null;

  for (const tok of tokens) {
    if (tok === 'OR' || tok === '|') {
      if (current.length > 0) {
        groups.push(current);
        current = [];
      }
      continue;
    }
    if (tok === 'AND') continue;
    const parsed = parseSingleToken(tok);
    if (parsed.invalidRegex && !invalidRegex) invalidRegex = parsed.invalidRegex;
    if (parsed.clause) current.push(parsed.clause);
  }
  if (current.length > 0) groups.push(current);

  return {
    raw: trimmed,
    groups,
    isEmpty: groups.length === 0,
    invalidRegex,
  };
}

function compareNum(lhs: number | null, op: ComparisonOp, rhs: number): boolean {
  if (lhs === null || !Number.isFinite(lhs)) return false;
  switch (op) {
    case '>=':
      return lhs >= rhs;
    case '>':
      return lhs > rhs;
    case '<=':
      return lhs <= rhs;
    case '<':
      return lhs < rhs;
    case '=':
      return Math.round(lhs) === Math.round(rhs);
  }
}

export function matchesParsedQuery(
  item: { job: ScoredJobRecord; liveTotal: number; liveBand: string | null; ageHours: number | null },
  parsed: ParsedSearchQuery,
  extras?: QueryMatchExtras
): boolean {
  if (parsed.isEmpty) return true;
  const { job, liveTotal, liveBand, ageHours } = item;
  const tagsLower = (extras?.tags || []).map((t) => t.toLowerCase());
  const noteLower = (extras?.note || '').toLowerCase();

  const anyHay = [
    job.title,
    job.company,
    job.location,
    (job.cities || []).join(' '),
    (job.platforms || []).join(' '),
    job.excerpt || '',
    (job.matched.priority_tools || []).join(' '),
    (job.matched.secondary_tools || []).join(' '),
    (job.matched.core || []).join(' '),
    (job.matched.techniques || []).join(' '),
    (job.verticals || []).join(' '),
    tagsLower.join(' '),
    noteLower,
  ]
    .join(' ')
    .toLowerCase();

  const checkClause = (clause: QueryClause): boolean => {
    let ok = false;
    if (clause.field === 'score') {
      ok = compareNum(liveTotal, clause.op, clause.value);
    } else if (clause.field === 'age') {
      ok = compareNum(ageHours, clause.op, clause.value);
    } else if (clause.regex) {
      ok = clause.regex.test(anyHay);
    } else {
      const needle = clause.value;
      switch (clause.field) {
        case 'company':
          ok = (job.company || '').toLowerCase().includes(needle);
          break;
        case 'title':
          ok = (job.title || '').toLowerCase().includes(needle);
          break;
        case 'tool':
          ok =
            (job.matched.priority_tools || []).some((t) => t.toLowerCase().includes(needle)) ||
            (job.matched.secondary_tools || []).some((t) => t.toLowerCase().includes(needle));
          break;
        case 'city':
          ok =
            (job.location || '').toLowerCase().includes(needle) ||
            (job.cities || []).some((c) => c.toLowerCase().includes(needle));
          break;
        case 'platform':
          ok = (job.platforms || []).some((p) => p.toLowerCase().includes(needle));
          break;
        case 'tier': {
          const band = (liveBand || '').toLowerCase();
          const empTier = (job.tier || '').toLowerCase();
          ok = band.includes(needle) || empTier === needle || empTier.includes(needle);
          break;
        }
        case 'tag':
          ok = tagsLower.some((t) => t.includes(needle));
          break;
        case 'vertical':
          ok =
            (job.primary_vertical || '').toLowerCase().includes(needle) ||
            (job.verticals || []).some((v) => v.toLowerCase().includes(needle));
          break;
        default:
          ok = anyHay.includes(needle);
          break;
      }
    }
    return clause.negated ? !ok : ok;
  };

  return parsed.groups.some((group) => group.every(checkClause));
}

export function extractHighlightTerms(parsed: ParsedSearchQuery): string[] {
  const out = new Set<string>();
  for (const group of parsed.groups) {
    for (const c of group) {
      if (c.negated || c.field === 'score' || c.field === 'age') continue;
      if (c.regex) continue;
      const val = c.value.trim();
      if (val.length >= 2) out.add(val);
    }
  }
  return Array.from(out).sort((a, b) => b.length - a.length).slice(0, 12);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface HighlightSegment {
  text: string;
  hit: boolean;
}

export function splitHighlightSegments(text: string, terms: string[]): HighlightSegment[] {
  if (!text) return [];
  const clean = terms.map((t) => t.trim()).filter((t) => t.length >= 2);
  if (clean.length === 0) return [{ text, hit: false }];

  const pattern = clean.map(escapeRegExp).join('|');
  const rx = new RegExp(`(${pattern})`, 'gi');
  const parts = text.split(rx);
  const lowerTerms = new Set(clean.map((t) => t.toLowerCase()));
  const segments: HighlightSegment[] = [];
  for (const p of parts) {
    if (!p) continue;
    segments.push({ text: p, hit: lowerTerms.has(p.toLowerCase()) });
  }
  return segments;
}

export const SEARCH_SYNTAX_EXAMPLES: { syntax: string; description: string }[] = [
  { syntax: '"credit risk"', description: 'Exact phrase match' },
  { syntax: 'SAS OR Python', description: 'Match either term' },
  { syntax: '-intern -junior', description: 'Exclude terms' },
  { syntax: 'company:TransUnion', description: 'Filter by employer name' },
  { syntax: 'tool:SAS tool:SQL', description: 'Require both tools' },
  { syntax: 'city:Bengaluru', description: 'Match any merged city' },
  { syntax: 'score:>=85 age:<=24', description: 'Numeric score or age (h)' },
  { syntax: 'tier:1 tag:Referral', description: 'Band tier or custom tag' },
  { syntax: '/ifrs\\s*9/i', description: 'Regex pattern match' },
];

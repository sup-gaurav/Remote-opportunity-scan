import type { AtsStatusRecord, EmployerRecord } from '../scanner/types';
import { creditTitleKind } from '../scanner/lanes';

/** Tenants scanned per run on top of those that have proved reliable. */
export const WORKDAY_TENANTS_PER_RUN = 20;
/** Consecutive successes after which a tenant is scanned on every run. */
const RELIABLE_STREAK = 3;
/** A blocked tenant jumps the queue this many times in a row, then waits its normal turn. */
const MAX_BLOCKED_RETRIES = 2;
/** Banks, bureaus, card issuers and lenders: the tenants that hire for credit risk. */
const CREDIT_HIRING_CATEGORIES = new Set(['A', 'B', 'C', 'F', 'G']);

export function isBlockedState(state: string | undefined): boolean {
  return Boolean(state) && state !== 'ok' && state !== 'partial';
}

/**
 * Chooses which Workday tenants this run scans. Workday answered HTTP 429 to 57 of 78 tenants when
 * all were scanned together, so each run takes ~20: recently blocked ones first (up to half), then
 * whichever has waited longest, with credit-hiring firms ageing twice as fast. Every batch runner computes this
 * from the same committed archive, so it must not depend on the current time.
 */
export function selectWorkdayTenants(
  employers: EmployerRecord[],
  previous: Record<string, AtsStatusRecord>,
  limit = WORKDAY_TENANTS_PER_RUN
): EmployerRecord[] {
  const workday = employers.filter((e) => e.ats?.type === 'workday');
  const attemptMs = (e: EmployerRecord) => Date.parse(previous[e.id]?.last_attempt_at || '') || 0;
  const newestMs = Math.max(0, ...workday.map(attemptMs));

  const ranked = workday.map((emp, idx) => {
    const prev = previous[emp.id];
    const blockedStreak = prev?.blocked_streak ?? (isBlockedState(prev?.state) ? 1 : 0);
    const retry = blockedStreak >= 1 && blockedStreak <= MAX_BLOCKED_RETRIES;
    const last = attemptMs(emp);
    const waitedHours = last === 0 ? 10_000 : (newestMs - last) / 3_600_000 + 1;
    const priority = CREDIT_HIRING_CATEGORIES.has(emp.category);
    return { emp, idx, retry, priority, due: waitedHours * (priority ? 2 : 1), reliable: (prev?.ok_streak ?? 0) >= RELIABLE_STREAK };
  });

  const byDue = ranked
    .filter((r) => !r.reliable)
    .sort((a, b) => b.due - a.due || Number(b.priority) - Number(a.priority) || a.idx - b.idx);
  // Retries get at most half the slots, otherwise chronically blocked tenants would starve the rest.
  const retries = byDue.filter((r) => r.retry).slice(0, Math.floor(limit / 2));
  const rotating = [...retries, ...byDue.filter((r) => !retries.includes(r))].slice(0, limit);
  return [...ranked.filter((r) => r.reliable), ...rotating].map((r) => r.emp);
}

/** Adds rotation history to a fresh result, given the tenant's previous record. */
export function withAttemptHistory(
  current: AtsStatusRecord,
  previous: AtsStatusRecord | undefined,
  attemptedAt: string
): AtsStatusRecord {
  const blocked = isBlockedState(current.state);
  return {
    ...current,
    scanned_this_run: true,
    last_attempt_at: attemptedAt,
    last_ok_at: blocked ? previous?.last_ok_at ?? null : attemptedAt,
    blocked_streak: blocked ? (previous?.blocked_streak ?? 0) + 1 : 0,
    ok_streak: blocked ? 0 : (previous?.ok_streak ?? 0) + 1,
  };
}

interface FacetNode {
  facetParameter?: string;
  descriptor?: string;
  id?: string;
  count?: number;
  values?: FacetNode[];
}

export interface IndiaFacet {
  applied: Record<string, string[]>;
  count: number;
}

const INDIA_FACET_RE = /\bindia\b/i;
const INDIA_CITY_FACET_RE =
  /\b(?:mumbai|bengaluru|bangalore|hyderabad|pune|chennai|gurugram|gurgaon|noida|new delhi|kolkata|ahmedabad)\b/i;

/**
 * Finds the India location filter in a Workday search response. Facet ids differ by tenant, so they
 * are read from the response. A country-level value wins over a list of Indian offices.
 */
export function findIndiaFacet(facets: unknown): { facet: IndiaFacet | null; hasLocationFacets: boolean } {
  let hasLocationFacets = false;
  let country: IndiaFacet | null = null;
  const offices = new Map<string, { ids: Set<string>; count: number }>();

  const walk = (nodes: unknown, param: string) => {
    if (!Array.isArray(nodes)) return;
    for (const node of nodes as FacetNode[]) {
      if (!node || typeof node !== 'object') continue;
      const nodeParam = node.facetParameter || param;
      const isLocation = /location|country/i.test(nodeParam);
      if (isLocation) hasLocationFacets = true;
      const label = String(node.descriptor || '').trim();
      if (isLocation && node.id && label) {
        const count = Number(node.count) || 0;
        if (/^india$/i.test(label)) {
          if (!country || count > country.count) country = { applied: { [nodeParam]: [node.id] }, count };
        } else if (INDIA_FACET_RE.test(label) || INDIA_CITY_FACET_RE.test(label)) {
          const entry = offices.get(nodeParam) || { ids: new Set<string>(), count: 0 };
          if (!entry.ids.has(node.id)) {
            entry.ids.add(node.id);
            entry.count += count;
          }
          offices.set(nodeParam, entry);
        }
      }
      walk(node.values, nodeParam);
    }
  };
  walk(facets, '');

  if (country) return { facet: country, hasLocationFacets };
  const best = [...offices.entries()].sort((a, b) => b[1].count - a[1].count)[0];
  return {
    facet: best ? { applied: { [best[0]]: [...best[1].ids] }, count: best[1].count } : null,
    hasLocationFacets,
  };
}

/** Order in which full JDs are read: open-to-India credit roles first, known office roles last. */
export function detailPriority(item: { title: string; loc: string; india?: boolean; remoteType?: string }): number {
  const where = `${item.title} ${item.loc} ${item.remoteType || ''}`;
  const kind = creditTitleKind(item.title);
  let score = kind === 'credit' ? 4 : kind === 'possible' ? 2 : 0;
  if (item.india || INDIA_FACET_RE.test(where) || INDIA_CITY_FACET_RE.test(where)) score += 5;
  if (/\bremote\b|work from home|\bwfh\b|home[- ]based/i.test(where)) score += 3;
  if (/hybrid|on[- ]?site|in[- ]?office/i.test(where)) score -= 10;
  return score;
}

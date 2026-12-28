import type { RawJobInput } from '../scanner/types';
import { creditTitleKind } from '../scanner/lanes';

type AtsResult = { rows: RawJobInput[]; state: string; error?: string };

/**
 * Workday sits behind a Cloudflare bot check that refuses about half its tenants per run, a different
 * half each time (probe and 40 archived runs, Dec 2026). Waiting rarely clears it, and the check is not
 * to be worked around. So every run asks all tenants and tries the refused ones once more, and coverage
 * builds up across runs. Other portals get the same second try for passing errors.
 */
export function needsSecondTry(state: string): boolean {
  return state !== 'ok' && state !== 'no_adapter';
}

/** Joins both tries of one tenant. Rows from a cut-short first try are kept. */
export function mergeTries(first: AtsResult, second: AtsResult): AtsResult {
  const rows = [...new Map([...first.rows, ...second.rows].map((r) => [r.id, r])).values()];
  if (second.state === 'ok') return { rows, state: 'ok' };
  const partial = [second, first].find((r) => r.state === 'partial');
  return { ...(partial || second), rows };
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

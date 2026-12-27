import type { RawJobInput, ScoredJobRecord } from '../scanner/types';

export type PostingState = 'open' | 'closed' | 'unknown';

export interface PostingCheck {
  id: string;
  state: PostingState;
  checked_at: string;
}

/** Most postings one batch runner re-reads. */
export const OPEN_CHECKS_PER_BATCH = 14;

/**
 * Splits the live shortlist across batch runners for a direct "is it still open" check: credit
 * risk roles first, then the postings that have gone longest without confirmation.
 */
export function selectOpenChecks(
  jobs: ScoredJobRecord[],
  batch: number,
  totalBatches: number,
  perBatch = OPEN_CHECKS_PER_BATCH
): ScoredJobRecord[] {
  const confirmed = (j: ScoredJobRecord) =>
    Math.max(Date.parse(j.last_seen) || 0, Date.parse(j.verified_open_at || '') || 0);
  return jobs
    .filter((j) => !j.closed && j.score && (!j.excluded || j.excluded === 'unverified_open'))
    .sort(
      (a, b) =>
        Number(b.lane === 'credit') - Number(a.lane === 'credit') ||
        confirmed(a) - confirmed(b) ||
        a.id.localeCompare(b.id)
    )
    .filter((_, idx) => (idx % totalBatches) + 1 === batch)
    .slice(0, perBatch);
}

/**
 * Applies the checks to the merged archive. A role any source listed in this run stays open: the
 * dead link is then one of several sources, or a repost.
 */
export function applyOpenChecks(
  jobs: Record<string, RawJobInput>,
  checks: PostingCheck[]
): { closed: number; confirmed: number } {
  const byAltId = new Map<string, string>();
  for (const job of Object.values(jobs)) for (const alt of job.alt_ids || []) byAltId.set(alt, job.id);
  let closed = 0;
  let confirmed = 0;
  for (const check of checks) {
    const job = jobs[check.id] || jobs[byAltId.get(check.id) || ''];
    if (!job) continue;
    if (check.state === 'open') {
      job.verified_open_at = check.checked_at;
      confirmed += 1;
    } else if (check.state === 'closed' && !job.in_latest_scan) {
      job.closed = true;
      job.closed_at = check.checked_at;
      closed += 1;
    }
  }
  return { closed, confirmed };
}

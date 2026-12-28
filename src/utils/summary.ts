import type { ScoredJobRecord } from '../scanner/types';

export const FRESH_HOURS = 30;
export const RECENT_HOURS = 72;
const VERIFIED_HOURS = 12;

interface EvaluatedRole {
  job: ScoredJobRecord;
  ageHours: number | null;
  liveBand: string | null;
}

/** Counts for the summary card. Reposts are not counted as fresh, because the role itself is older. */
export function summarizeRoles(roles: EvaluatedRole[]) {
  const within = (hours: number) =>
    roles.filter((r) => !r.job.reposted && r.ageHours !== null && r.ageHours <= hours);
  const fresh = within(FRESH_HOURS);
  const recent = within(RECENT_HOURS);
  return {
    fresh: fresh.length,
    recent: recent.length,
    verifiedFresh: fresh.filter((r) => (r.ageHours ?? Infinity) < VERIFIED_HOURS || r.job.platforms.length > 1).length,
    tier1: roles.filter((r) => r.liveBand === 'Tier 1').length,
    tier2: roles.filter((r) => r.liveBand === 'Tier 2').length,
    employersHiring: new Set(recent.map((r) => r.job.employer_id).filter(Boolean)).size,
  };
}

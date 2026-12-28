import type { AtsStatusRecord } from './types';

const DAY_MS = 24 * 3_600_000;

/** A portal answered if at least one search came back, even when later ones were refused ("partial"). */
export function portalAnswered(record: Pick<AtsStatusRecord, 'state'>): boolean {
  return record.state === 'ok' || record.state === 'partial';
}

/** Stamps each portal with the last time it answered, carrying the time over from the previous scan. */
export function stampLastAnswered(
  current: Record<string, AtsStatusRecord>,
  previous: Record<string, AtsStatusRecord>,
  previousFinished: string | null,
  finishedIso: string
): Record<string, AtsStatusRecord> {
  return Object.fromEntries(
    Object.entries(current).map(([id, record]) => {
      const before = previous[id];
      const last = portalAnswered(record)
        ? finishedIso
        : before?.last_answered ?? (before && portalAnswered(before) ? previousFinished : null);
      return [id, { ...record, last_answered: last }];
    })
  );
}

export function portalCoverage(records: Record<string, AtsStatusRecord>, nowMs: number) {
  const all = Object.values(records);
  const answered = all.filter(portalAnswered);
  return {
    answered: answered.length,
    partial: answered.filter((r) => r.state === 'partial').length,
    answered24h: all.filter((r) => r.last_answered && nowMs - Date.parse(r.last_answered) <= DAY_MS).length,
  };
}

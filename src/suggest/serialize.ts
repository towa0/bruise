import type { JsonValue, ProbeOutcome, ProbedCandidate, RefusalReason } from './types.js';

/**
 * Runs inside the probe test in the workspace copy, so it is source text and not a function of this module.
 * It turns what a call returned or threw into a JSON-safe record, or names why the value cannot be pinned.
 */
export const SERIALIZER_SOURCE = `
const bruiseRefuse = (reason) => ({ refused: reason });
const bruiseJson = (value, top) => {
  if (value === undefined) return bruiseRefuse('output-void');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return { json: value };
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return bruiseRefuse('output-nan');
    if (!Number.isFinite(value)) return bruiseRefuse('output-infinity');
    if (Object.is(value, -0)) return bruiseRefuse('output-negative-zero');
    return { json: value };
  }
  if (typeof value === 'bigint') return bruiseRefuse('output-bigint');
  if (typeof value === 'function') return bruiseRefuse('output-function');
  if (typeof value === 'symbol') return bruiseRefuse('output-instance');
  if (value instanceof Date) return bruiseRefuse('output-date');
  if (Array.isArray(value)) {
    const items = [];
    for (let index = 0; index < value.length; index += 1) {
      if (!(index in value)) return bruiseRefuse('output-void');
      const item = bruiseJson(value[index], false);
      if (item.refused) return item;
      items.push(item.json);
    }
    return { json: items };
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return bruiseRefuse('output-instance');
  const record = {};
  for (const key of Object.keys(value)) {
    const item = bruiseJson(value[key], false);
    if (item.refused) return item;
    record[key] = item.json;
  }
  return { json: record };
};
const bruiseThrown = (error) => {
  if (error !== null && typeof error === 'object' && typeof error.message === 'string') {
    return 'throws ' + (typeof error.name === 'string' ? error.name : 'Error') + ': ' + error.message;
  }
  return 'throws ' + typeof error + ': ' + String(error);
};
const bruiseRecord = async (call) => {
  try {
    return bruiseJson(await call(), true);
  } catch (error) {
    return { throws: bruiseThrown(error) };
  }
};
`;

export type RawRecord = { readonly json: JsonValue } | { readonly refused: RefusalReason } | { readonly throws: string };

function outcomeOf(record: RawRecord): ProbeOutcome {
  if ('json' in record) return { kind: 'value', json: record.json };
  if ('refused' in record) return { kind: 'refused', reason: record.refused };
  return { kind: 'throws', text: record.throws };
}

/**
 * Keeps a candidate only when two separate runs recorded the same thing. Identical thrown errors and identical
 * refusals are kept too: what is consistent is a fact about the function even when it cannot be pinned.
 */
export function compareRuns(first: readonly RawRecord[], second: readonly RawRecord[]): readonly ProbeOutcome[] {
  return first.map((record, index) => {
    const other = second[index];
    return other !== undefined && JSON.stringify(record) === JSON.stringify(other) ? outcomeOf(record) : ({ kind: 'differs' } as const);
  });
}

export type Judged = { readonly usable: readonly ProbedCandidate[] } | { readonly refused: RefusalReason };

/** The candidates a suggestion can pin, or the one reason none can. */
export function judgeProbe(probed: readonly ProbedCandidate[]): Judged {
  const usable = probed.filter(({ outcome }) => outcome.kind === 'value' || outcome.kind === 'throws');
  if (usable.some(({ outcome }) => outcome.kind === 'value')) return { usable };
  if (probed.length > 0 && usable.length === probed.length) return { refused: 'output-always-throws' };
  if (probed.some(({ outcome }) => outcome.kind === 'differs')) return { refused: 'output-differs' };
  const refusals = probed.flatMap(({ outcome }) => (outcome.kind === 'refused' ? [outcome.reason] : []));
  return { refused: refusals[0] ?? 'output-differs' };
}

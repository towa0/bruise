import { sampleValues } from '../domains.js';
import type { Arg, Candidate, CandidateContext, CandidateGenerator } from '../types.js';

/** The plainest argument list: the first sample value of each parameter, or null when one has none. */
export function baseArguments(context: CandidateContext): readonly Arg[] | null {
  const args: Arg[] = [];
  for (const param of context.fn.params) {
    const [first] = sampleValues(param.domain);
    if (first === undefined && !param.optional) return null;
    args.push(first);
  }
  return args;
}

/** Values of each type, one parameter at a time around the plainest argument list. */
export const defaults: CandidateGenerator = {
  source: 'default',
  generate(context: CandidateContext): readonly Candidate[] {
    const base = baseArguments(context);
    if (base === null) return [];
    const found: Candidate[] = [{ args: base, source: 'default', rank: 3 }];
    for (const [index, param] of context.fn.params.entries()) {
      const samples = param.optional ? [...sampleValues(param.domain), undefined] : sampleValues(param.domain);
      for (const sample of samples) {
        if (sample === base[index]) continue;
        found.push({ args: base.map((arg, position) => (position === index ? sample : arg)), source: 'default', rank: 3 });
      }
    }
    return found;
  },
};

import type ts from 'typescript';
import type { Position } from '../core/index.js';

/** Why a function or an output cannot be suggested for. The text is what the report shows. */
export const REFUSALS = {
  'not-exported': 'the function is not exported',
  'class-method': 'the function is a method of a class or object',
  'needs-this': 'the function needs this',
  'module-level': 'the mutant is in module-level code, not in a function',
  generator: 'the function is a generator',
  overloaded: 'the function is overloaded',
  'parameter-function': 'a parameter is a function or callback',
  'parameter-generic': 'a parameter has an unresolved generic type',
  'parameter-any': 'a parameter is any or unknown',
  'parameter-rest': 'the function has a rest parameter',
  'parameter-instance': 'a parameter is a class instance, Map or Set',
  'parameter-recursive': 'a parameter has a recursive type',
  'parameter-enum-not-exported': 'a parameter is an enum that is not exported from the function\'s module',
  'effect-network': 'the code calls fetch or http',
  'effect-fs': 'the code uses the file system or a child process',
  'effect-env': 'the code reads process.env',
  'effect-module-state': 'the code writes module state',
  'effect-time': 'the code depends on timers or the clock',
  'effect-random': 'the code is random',
  'effect-locale': 'the code depends on the time zone or locale',
  'output-void': 'the output is void or undefined',
  'output-nan': 'the output is NaN',
  'output-infinity': 'the output is Infinity',
  'output-negative-zero': 'the output is -0',
  'output-bigint': 'the output is a bigint',
  'output-date': 'the output is a Date',
  'output-instance': 'the output is a class instance or a symbol',
  'output-function': 'the output is a function',
  'output-differs': 'the output differs between probes',
  'output-always-throws': 'the function throws on every candidate',
  'project-no-tsconfig': 'the project has no tsconfig.json',
  'project-module-fails-to-load': 'the module fails to load',
  'project-several-vitest-projects': 'there are several Vitest projects and none clearly owns the file',
  'module-outside-workspace': 'module resolves outside the workspace copy',
} as const;

export type RefusalReason = keyof typeof REFUSALS;

export type Refusal = { readonly refused: RefusalReason; readonly detail: string | null };

/** Values a candidate passes: JSON, plus undefined for an omitted optional argument. */
export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };
export type Arg = JsonValue | undefined;

export type CandidateSource = 'existing-call' | 'boundary' | 'default';

export interface Candidate {
  readonly args: readonly Arg[];
  readonly source: CandidateSource;
  /** Lower is tried first: existing calls, then boundaries traced to the mutated expression, then other boundaries, then defaults. */
  readonly rank: number;
}

export type Domain =
  | { readonly kind: 'number' }
  | { readonly kind: 'string' }
  | { readonly kind: 'boolean' }
  | { readonly kind: 'null' }
  | { readonly kind: 'undefined' }
  | { readonly kind: 'literals'; readonly values: readonly (string | number | boolean)[] }
  | { readonly kind: 'enum'; readonly name: string; readonly members: readonly { readonly name: string; readonly value: string | number }[] }
  | { readonly kind: 'array'; readonly element: Domain }
  | { readonly kind: 'object'; readonly properties: readonly { readonly name: string; readonly optional: boolean; readonly domain: Domain }[] }
  | { readonly kind: 'union'; readonly members: readonly Domain[] };

export interface ParamInfo {
  readonly name: string;
  readonly optional: boolean;
  readonly domain: Domain;
}

export interface TargetFunction {
  /** Repo-relative path with forward slashes. */
  readonly file: string;
  readonly name: string;
  readonly isDefaultExport: boolean;
  readonly isAsync: boolean;
  readonly params: readonly ParamInfo[];
  readonly node: ts.FunctionLikeDeclaration;
}

export interface MutationSite {
  readonly file: string;
  readonly start: Position;
  readonly end: Position;
  readonly mutatorName: string;
  readonly replacement: string;
}

export interface CandidateContext {
  readonly fn: TargetFunction;
  readonly mutant: MutationSite;
  readonly program: ts.Program;
  readonly root: string;
  /** Candidates earlier generators produced; the boundary generator varies their arguments. */
  readonly known: readonly Candidate[];
}

/** A source of candidate argument lists. Another generator can be added by implementing this. */
export interface CandidateGenerator {
  readonly source: CandidateSource;
  generate(context: CandidateContext): readonly Candidate[];
}

export type ProbeOutcome =
  | { readonly kind: 'value'; readonly json: JsonValue }
  | { readonly kind: 'throws'; readonly text: string }
  | { readonly kind: 'refused'; readonly reason: RefusalReason }
  | { readonly kind: 'differs' };

export interface ProbedCandidate {
  readonly candidate: Candidate;
  readonly outcome: ProbeOutcome;
}

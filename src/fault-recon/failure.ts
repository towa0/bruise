import path from 'node:path';
import { isTestFile, toPosix, WORK_DIR_NAME, type FailureEvidence } from '../core/index.js';
import { parseStack, type StackFrame } from './call-site.js';

const MAX_CAUSE_DEPTH = 5;
const MAX_ERROR_LENGTH = 200;

type Origin = 'project' | 'test' | 'other';

interface Raised {
  readonly origin: Origin;
  readonly at: string | null;
}

function originOf(frame: StackFrame, targetRoot: string): Raised {
  const file = toPosix(path.relative(targetRoot, frame.file));
  if (file === '' || file.startsWith('..') || path.isAbsolute(file)) return { origin: 'other', at: null };
  const segments = file.split('/');
  if (segments.includes('node_modules') || segments[0] === WORK_DIR_NAME) return { origin: 'other', at: null };
  return isTestFile(file) ? { origin: 'test', at: null } : { origin: 'project', at: `${file}:${frame.line}` };
}

function stackOf(error: object): string | null {
  const { stack } = error as { stack?: unknown };
  return typeof stack === 'string' ? stack : null;
}

/** Judged by the first file frame of the error's stack, the rule for an error that does not lead to the fault. */
function raisedBy(error: object, targetRoot: string): Raised {
  const stack = stackOf(error);
  const frame = stack === null ? undefined : parseStack(stack)[0];
  return frame === undefined ? { origin: 'other', at: null } : originOf(frame, targetRoot);
}

/**
 * Judged by the innermost frame of the error's own stack, where it was constructed. A runtime frame, an async caller
 * frame or no frame at all means the runtime or a dependency built it, even when project frames follow.
 */
function constructedBy(error: object, targetRoot: string): Raised {
  const stack = stackOf(error);
  const first = stack?.split('\n').find((line) => /^\s*at /.test(line));
  if (first === undefined || /^\s*at async /.test(first)) return { origin: 'other', at: null };
  const frame = parseStack(first)[0];
  return frame === undefined ? { origin: 'other', at: null } : originOf(frame, targetRoot);
}

export function constructedInProject(error: object, targetRoot: string): boolean {
  return constructedBy(error, targetRoot).origin === 'project';
}

export function errorLine(error: unknown): string {
  const { name, message } = typeof error === 'object' && error !== null ? (error as { name?: unknown; message?: unknown }) : {};
  const text = typeof message === 'string' ? `${typeof name === 'string' ? name : 'Error'}: ${message}` : String(error);
  const line = text.split('\n').find((entry) => entry.trim() !== '')?.trim() ?? text;
  return line.length > MAX_ERROR_LENGTH ? `${line.slice(0, MAX_ERROR_LENGTH - 3)}...` : line;
}

export interface TracedFailure {
  readonly evidence: FailureEvidence;
  /** The fault's own error the failure led back to; set for fault-escaped only. */
  readonly faultError: object | null;
}

/**
 * Judges a failure by its error. The fault's own error, found by identity along the cause chain, escaped unless
 * an error in front of it was constructed in project or test code; that says the fault was dealt with before it.
 * An error that does not lead to the fault is judged by the first file frame of its stack.
 */
export function traceFailure(
  error: unknown,
  via: FailureEvidence['via'],
  targetRoot: string,
  isFaultError: (value: object) => boolean,
): TracedFailure {
  const evidence = { via, error: errorLine(error), raisedAt: null };
  const chain: object[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && typeof current === 'object' && current !== null; depth += 1) {
    chain.push(current);
    current = (current as { cause?: unknown }).cause;
  }
  const faultAt = chain.findIndex(isFaultError);
  const judge = faultAt === -1 ? raisedBy : constructedBy;
  for (const [index, link] of chain.entries()) {
    if (index === faultAt) return { evidence: { ...evidence, kind: 'fault-escaped' }, faultError: link };
    if ((link as { name?: unknown }).name === 'AssertionError') return { evidence: { ...evidence, kind: 'raised-by-test' }, faultError: null };
    const raised = judge(link, targetRoot);
    if (raised.origin === 'project') return { evidence: { ...evidence, kind: 'raised-by-project', raisedAt: raised.at }, faultError: null };
    if (raised.origin === 'test') return { evidence: { ...evidence, kind: 'raised-by-test' }, faultError: null };
  }
  return { evidence: { ...evidence, kind: 'unattributed' }, faultError: null };
}

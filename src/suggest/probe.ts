import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { importedEnums, renderArguments } from './render.js';
import { compareRuns, judgeProbe, SERIALIZER_SOURCE, type Judged, type RawRecord } from './serialize.js';
import { importSpecifier, type TestStyle } from './style.js';
import type { Candidate, ProbedCandidate, Refusal, TargetFunction } from './types.js';
import { firstLine, runTestFile } from './vitest-run.js';
import type { Workspace } from './workspace.js';

export interface ProbeRequest {
  readonly workspace: Workspace;
  readonly fn: TargetFunction;
  readonly style: TestStyle;
  /** Repo-relative path, from the target root, where the suggestion is meant to go; the probe file sits beside it. */
  readonly applyTo: string;
  readonly candidates: readonly Candidate[];
  /** Each of the two runs is stopped after this long. */
  readonly timeoutMs: number;
}

export type ProbeResult =
  | { readonly refused: Refusal }
  | { readonly probed: readonly ProbedCandidate[]; readonly judged: Judged };

export class ProbeError extends Error {
  override readonly name = 'ProbeError';
}

export const NETWORK_BLOCKED_MESSAGE = 'the network is blocked while bruise probes';

const BLOCK_NETWORK = [
  `const bruiseBlocked = () => { throw new Error('${NETWORK_BLOCKED_MESSAGE}'); };`,
  'globalThis.fetch = bruiseBlocked;',
  'for (const name of ["connect", "createConnection"]) net[name] = bruiseBlocked;',
  'net.Socket.prototype.connect = bruiseBlocked;',
].join('\n');

function probeSource(request: ProbeRequest, out: string): string {
  const { fn, style } = request;
  const specifier = importSpecifier(style, request.applyTo, fn.file);
  const enums = importedEnums(fn);
  const imported = fn.isDefaultExport ? `${fn.name}${enums.length > 0 ? `, { ${enums.join(', ')} }` : ''}` : `{ ${[fn.name, ...enums].join(', ')} }`;
  const cases = request.candidates.map((candidate) => `[${renderArguments(candidate.args, fn.params, style)}]`);
  return [
    "import fs from 'node:fs';",
    "import net from 'node:net';",
    "import { it } from 'vitest';",
    `import ${imported} from ${JSON.stringify(specifier)};`,
    SERIALIZER_SOURCE,
    BLOCK_NETWORK,
    `const bruiseCases = [\n  ${cases.join(',\n  ')},\n];`,
    "it('bruise probe', async () => {",
    '  const results = [];',
    `  for (const args of bruiseCases) results.push(await bruiseRecord(() => ${fn.name}(...args)));`,
    `  fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify(results));`,
    '});',
    '',
  ].join('\n');
}

async function runOnce(request: ProbeRequest, probeFile: string, run: number): Promise<readonly RawRecord[] | Refusal> {
  const { workspace } = request;
  const out = path.join(workspace.root, `.bruise-probe-${randomUUID()}.json`);
  try {
    fs.writeFileSync(probeFile, probeSource(request, out));
    const finished = await runTestFile(workspace, probeFile, request.timeoutMs);
    if (finished.timedOut) throw new ProbeError(`probe run ${String(run)} did not finish within ${String(request.timeoutMs)} ms`);
    const { file } = finished;
    if (file === null) {
      const relative = path.relative(workspace.targetRoot, probeFile).split(path.sep).join('/');
      throw new ProbeError(`no test ran for ${relative}: check that the Vitest include matches it; ${firstLine(finished.output)}`);
    }
    if (file.tests.length === 0) return { refused: 'project-module-fails-to-load', detail: firstLine(file.message) };
    const failed = file.tests.find((entry) => !entry.passed);
    if (failed !== undefined) throw new ProbeError(`the probe test failed: ${failed.message}`);
    return JSON.parse(fs.readFileSync(out, 'utf8')) as RawRecord[];
  } finally {
    fs.rmSync(out, { force: true });
  }
}

/**
 * Calls the function with each candidate in two separate plain Vitest runs inside the workspace copy, with the
 * network blocked, and keeps what both runs recorded identically.
 */
export async function probeFunction(request: ProbeRequest): Promise<ProbeResult> {
  const probeFile = path.join(request.workspace.targetRoot, request.applyTo.replace(/\.bruise(-\d+)?\.test\.ts$/, '.bruise-probe.test.ts'));
  fs.mkdirSync(path.dirname(probeFile), { recursive: true });
  try {
    const first = await runOnce(request, probeFile, 1);
    if (!Array.isArray(first)) return { refused: first as Refusal };
    const second = await runOnce(request, probeFile, 2);
    if (!Array.isArray(second)) return { refused: second as Refusal };
    const outcomes = compareRuns(first as RawRecord[], second as RawRecord[]);
    const probed = request.candidates.map((candidate, index): ProbedCandidate => ({ candidate, outcome: outcomes[index] ?? { kind: 'differs' } }));
    return { probed, judged: judgeProbe(probed) };
  } finally {
    fs.rmSync(probeFile, { force: true });
  }
}

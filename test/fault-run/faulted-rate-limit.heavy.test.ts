import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as vitestNode from 'vitest/node';
import type { ScopeRange } from '../../src/core/index.js';
import { scopeDiff } from '../../src/diff-scoper/index.js';
import { pristineFingerprints, type Fingerprints } from '../../src/fault-recon/conflicts.js';
import { combineSite } from '../../src/fault-run/combine.js';
import { discoverCallSites } from '../../src/fault-run/discover.js';
import { runFaultedSite } from '../../src/fault-run/faulted.js';
import type { CallSite, Discovery } from '../../src/fault-run/types.js';
import { createSampleApp, type SampleApp } from '../helpers/sample-app.js';

const TIMEOUT_MS = 60_000;

const SOURCE = [
  "import http from 'node:http';",
  '',
  'export async function handledRate(baseUrl: string): Promise<number> {',
  '  const response = await fetch(`${baseUrl}/handled`);',
  '  if (response.status === 429) return 1;',
  '  return ((await response.json()) as { rate: number }).rate;',
  '}',
  '',
  'export async function ignoringRate(baseUrl: string): Promise<number> {',
  '  const response = await fetch(`${baseUrl}/ignoring`);',
  '  return ((await response.json()) as { rate: number }).rate;',
  '}',
  '',
  'export async function mishandlingRate(baseUrl: string): Promise<number> {',
  '  const response = await fetch(`${baseUrl}/mishandling`);',
  "  if (response.status === 404) throw new Error('no rate');",
  '  return ((await response.json()) as { rate: number }).rate;',
  '}',
  '',
  'export async function patientRate(baseUrl: string): Promise<number> {',
  '  for (;;) {',
  '    const response = await fetch(`${baseUrl}/patient`);',
  '    if (response.status !== 429) return ((await response.json()) as { rate: number }).rate;',
  "    await new Promise((resolve) => setTimeout(resolve, Number(response.headers.get('retry-after')) * 1000));",
  '  }',
  '}',
  '',
  'export function handledHttpRate(baseUrl: string): Promise<number> {',
  '  return new Promise((resolve, reject) => {',
  '    const request = http.get(`${baseUrl}/http-handled`, (response) => {',
  '      if (response.statusCode === 429) {',
  '        response.resume();',
  '        resolve(1);',
  '        return;',
  '      }',
  "      let text = '';",
  "      response.on('data', (chunk: Buffer) => (text += chunk.toString()));",
  "      response.on('end', () => resolve((JSON.parse(text) as { rate: number }).rate));",
  '    });',
  "    request.on('error', reject);",
  '  });',
  '}',
  '',
  'export function ignoringHttpRate(baseUrl: string): Promise<number> {',
  '  return new Promise((resolve, reject) => {',
  '    const request = http.get(`${baseUrl}/http-ignoring`, (response) => {',
  "      let text = '';",
  "      response.on('data', (chunk: Buffer) => (text += chunk.toString()));",
  "      response.on('end', () => {",
  '        try {',
  '          resolve((JSON.parse(text) as { rate: number }).rate);',
  '        } catch (error) {',
  '          reject(error);',
  '        }',
  '      });',
  '    });',
  "    request.on('error', reject);",
  '  });',
  '}',
  '',
  'export function patientHttpRate(baseUrl: string): Promise<number> {',
  '  return new Promise((resolve, reject) => {',
  '    const request = http.get(`${baseUrl}/http-patient`, (response) => {',
  '      if (response.statusCode === 429) {',
  '        response.resume();',
  "        setTimeout(() => resolve(patientHttpRate(baseUrl)), Number(response.headers['retry-after']) * 1000);",
  '        return;',
  '      }',
  "      let text = '';",
  "      response.on('data', (chunk: Buffer) => (text += chunk.toString()));",
  "      response.on('end', () => resolve((JSON.parse(text) as { rate: number }).rate));",
  '    });',
  "    request.on('error', reject);",
  '  });',
  '}',
  '',
].join('\n');

const NAMES = ['handledRate', 'ignoringRate', 'mishandlingRate', 'patientRate', 'handledHttpRate', 'ignoringHttpRate', 'patientHttpRate'] as const;
const ROUTES = ['handled', 'ignoring', 'mishandling', 'patient', 'http-handled', 'http-ignoring', 'http-patient'];

const TEST = [
  "import { afterAll, beforeAll, expect, it } from 'vitest';",
  `import { ${NAMES.join(', ')} } from '../src/limits.js';`,
  "import { startServer, type TestServer } from './helpers/server.js';",
  '',
  'let server: TestServer;',
  '',
  'beforeAll(async () => {',
  `  server = await startServer({ ${ROUTES.map((route) => `'GET /${route}': { body: { rate: 1.5 } }`).join(', ')} });`,
  '});',
  'afterAll(() => server.close());',
  '',
  ...NAMES.map((name) => `it('${name}', async () => {\n  expect(await ${name}(server.url)).toBe(1.5);\n});\n`),
].join('\n');

let pristine: Fingerprints;
let ranges: readonly ScopeRange[];
let app: SampleApp;
let discovery: Discovery;

beforeAll(async () => {
  pristine = await pristineFingerprints();
  app = createSampleApp();
  app.write('src/limits.ts', SOURCE);
  app.write('test/limits.test.ts', TEST);
  ranges = (await scopeDiff({ repoRoot: app.dir, mode: 'enclosing-functions' })).ranges;
  discovery = await discoverCallSites({ targetRoot: app.dir, configFile: path.join(app.dir, 'vitest.config.ts'), ranges, vitestNode, pristine });
}, TIMEOUT_MS);

afterAll(() => app.cleanup());

function siteOf(name: (typeof NAMES)[number]): CallSite {
  const site = discovery.sites.find((entry) => entry.functionName === name);
  if (site === undefined) throw new Error(`no call site in ${name}`);
  return site;
}

async function faulted(name: (typeof NAMES)[number]) {
  const site = siteOf(name);
  const run = await runFaultedSite({
    targetRoot: app.dir,
    configFile: path.join(app.dir, 'vitest.config.ts'),
    vitestNode,
    pristine,
    site,
    tests: site.reachedBy,
    ranges,
    deadlineMs: 400,
    kind: 'http-429',
  });
  return combineSite(site, run.tests, 'http-429');
}

describe('http-429 runs', () => {
  it.each([
    ['handledRate', 'status-checked', null],
    ['handledHttpRate', 'status-checked', null],
    ['ignoringRate', 'status-ignored', 'rate-limit-ignored'],
    ['ignoringHttpRate', 'status-ignored', 'rate-limit-ignored'],
    ['mishandlingRate', 'status-mishandled', 'rate-limit-mishandled'],
  ] as const)(
    'judges %s as %s',
    async (name, verdict, findingKind) => {
      const result = await faulted(name);
      expect(result, result.reason).toMatchObject({ kind: 'http-429', verdict, findingKind });
    },
    TIMEOUT_MS,
  );

  it.each(['patientRate', 'patientHttpRate'] as const)(
    'is inconclusive, with no finding, when %s respects Retry-After until the test times out',
    async (name) => {
      const result = await faulted(name);
      expect(result).toMatchObject({ kind: 'http-429', verdict: 'inconclusive', findingKind: null });
      expect(result.reason).toContain('neither an error from the 429 response nor raised by project or test code');
      expect(result.reason).toContain('Test timed out');
      expect(result.tests[0]?.injected?.observation.attempts).toBeGreaterThan(1);
    },
    TIMEOUT_MS,
  );
});

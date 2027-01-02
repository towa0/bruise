import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as vitestNode from 'vitest/node';
import type { ScopeMode } from '../../src/core/index.js';
import { scopeDiff, type DiffScope } from '../../src/diff-scoper/index.js';
import { discoverCallSites, type DiscoveryRequest } from '../../src/fault-run/discover.js';
import type { CallSite, Discovery } from '../../src/fault-run/index.js';
import { addWrapperModule } from '../helpers/fault-fixtures.js';
import { createSampleApp, history, type SampleApp } from '../helpers/sample-app.js';
import type { TempRepo } from '../helpers/temp-repo.js';

const TIMEOUT_MS = 60_000;

async function discover(
  app: SampleApp,
  mode: ScopeMode,
  durationOf?: DiscoveryRequest['durationOf'],
): Promise<{ scope: DiffScope; discovery: Discovery }> {
  const scope = await scopeDiff({ repoRoot: app.dir, mode });
  const discovery = await discoverCallSites({
    ...(durationOf === undefined ? {} : { durationOf }),
    targetRoot: app.dir,
    configFile: path.join(app.dir, 'vitest.config.ts'),
    ranges: scope.ranges,
    vitestNode,
  });
  return { scope, discovery };
}

function siteAt(discovery: Discovery, repo: TempRepo, file: string, snippet: string): CallSite | undefined {
  const line = repo.lineOf(file, snippet);
  return discovery.sites.find((site) => site.file === file && site.line === line);
}

function reachingTests(site: CallSite | undefined): string[] {
  return (site?.reachedBy ?? []).map(({ test }) => `${test.file} > ${test.name}`);
}

describe('call-site discovery on the sample app', () => {
  let app: SampleApp;
  let scope: DiffScope;
  let discovery: Discovery;

  beforeAll(async () => {
    app = createSampleApp();
    history.clientChanges(app);
    ({ scope, discovery } = await discover(app, 'changed-lines'));
  }, TIMEOUT_MS);

  afterAll(() => app.cleanup());

  it('completes and finds each changed call with the test whose body reaches it', () => {
    expect(discovery.status).toBe('completed');
    expect(discovery.sites.map((site) => site.file)).toEqual([
      'src/clients/inventory.ts',
      'src/clients/profile.ts',
      'src/telemetry.ts',
    ]);
    expect(reachingTests(siteAt(discovery, app, 'src/clients/inventory.ts', 'await fetch('))).toEqual([
      'test/product-page.test.ts > renders a product page for the requested sku',
    ]);
    expect(reachingTests(siteAt(discovery, app, 'src/clients/profile.ts', 'await fetch('))).toEqual([
      'test/profile.test.ts > loads a profile',
    ]);
    expect(reachingTests(siteAt(discovery, app, 'src/telemetry.ts', 'void fetch('))).toEqual([
      'test/checkout.test.ts > returns the discounted total',
    ]);
  });

  it('describes a site by its innermost frame and keeps the callers', () => {
    const site = siteAt(discovery, app, 'src/clients/inventory.ts', 'await fetch(');
    expect(site).toMatchObject({
      key: `src/clients/inventory.ts:${site?.line}:${site?.column}`,
      functionName: 'checkStock',
      path: 'fetch',
      scopeKind: 'changed',
      reachedFrom: ['src/clients/inventory.ts checkStock'],
      unattributedCalls: 0,
    });
    expect(site?.reachedBy.map((entry) => entry.reachedFrom)).toEqual([['src/clients/inventory.ts checkStock']]);
    expect(site?.frames.map((frame) => frame.file)).toEqual(['src/clients/inventory.ts', 'src/product-page.ts']);
    expect(site?.reachedBy[0]?.calls).toBe(1);
    expect(site?.reachedBy[0]?.durationMs).toBeGreaterThan(0);
  });

  it('leaves out a call whose own line did not change', () => {
    expect(siteAt(discovery, app, 'src/clients/ledger.ts', 'http.request(')).toBeUndefined();
    expect(discovery.outOfScopeSites).toBe(1);
  });

  it('reports a test file that replaces fetch as a conflict and finds no site under it', () => {
    expect(discovery.conflicts).toEqual([{ testFile: 'test/notifications.test.ts', patched: ['fetch'] }]);
    expect(discovery.sites.some((site) => site.file === 'src/notifications.ts')).toBe(false);
  });

  it('finds no site for a call the only related test mocks away', () => {
    expect(discovery.sites.some((site) => site.file === 'src/clients/rates.ts')).toBe(false);
  });

  it('leaves nothing behind in the target', async () => {
    expect(fs.readdirSync(path.join(app.dir, '.bruise'))).toEqual(['.gitignore']);
    expect(await scopeDiff({ repoRoot: app.dir, mode: 'changed-lines' })).toEqual(scope);
    expect(scope.dirty).toBe(false);
  });
});

describe('call-site discovery with enclosing functions', () => {
  let app: SampleApp;
  let discovery: Discovery;

  beforeAll(async () => {
    app = createSampleApp();
    history.clientChanges(app);
    ({ discovery } = await discover(app, 'enclosing-functions'));
  }, TIMEOUT_MS);

  afterAll(() => app.cleanup());

  it('includes an http call inside a changed function', () => {
    const site = siteAt(discovery, app, 'src/clients/ledger.ts', 'http.request(');
    // The call sits in a Promise executor, so its name comes from the function around it.
    expect(site).toMatchObject({
      path: 'http',
      scopeKind: 'enclosing-function',
      functionName: 'postLedgerEntry',
      reachedFrom: ['src/clients/ledger.ts postLedgerEntry'],
    });
    expect(reachingTests(site)).toEqual(['test/ledger.test.ts > posts a ledger entry']);
    expect(discovery.outOfScopeSites).toBe(0);
  });
});

const PING_SOURCE = [
  'export function ping(baseUrl: string): Promise<number> {',
  '  return fetch(`${baseUrl}/ping`).then((response) => response.status);',
  '}',
  '',
  'export function pong(baseUrl: string): Promise<number> {',
  '  return fetch(`${baseUrl}/pong`).then((response) => response.status);',
  '}',
  '',
  "export const warmed = fetch('http://127.0.0.1:1/warm').catch(() => undefined);",
  '',
].join('\n');

const HOOKS_TEST = [
  "import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';",
  "import { ping } from '../src/ping.js';",
  "import { startServer, type TestServer } from './helpers/server.js';",
  '',
  'let server: TestServer;',
  '',
  'beforeAll(async () => {',
  "  server = await startServer({ 'GET /ping': { body: null } });",
  '  await ping(server.url);',
  '});',
  'beforeEach(async () => {',
  '  await ping(server.url);',
  '});',
  'afterEach(async () => {',
  '  await ping(server.url);',
  '});',
  'afterAll(() => server.close());',
  '',
  "it('pings from its body', async () => {",
  '  expect(await ping(server.url)).toBe(200);',
  '});',
  '',
  "it('pings only from hooks', () => {",
  '  expect(server.url).toContain(\'127.0.0.1\');',
  '});',
  '',
  "it('pings and then fails', async () => {",
  '  expect(await ping(server.url)).toBe(500);',
  '});',
  '',
].join('\n');

const CONCURRENT_TEST = [
  "import { afterAll, beforeAll, expect, it } from 'vitest';",
  "import { ping, pong } from '../src/ping.js';",
  "import { startServer, type TestServer } from './helpers/server.js';",
  '',
  'let server: TestServer;',
  'const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));',
  '',
  'beforeAll(async () => {',
  "  server = await startServer({ 'GET /ping': { body: null }, 'GET /pong': { body: null } });",
  '});',
  'afterAll(() => server.close());',
  '',
  "it.concurrent('pings late', async () => {",
  '  await sleep(40);',
  '  expect(await ping(server.url)).toBe(200);',
  '});',
  '',
  "it.concurrent('pongs early', async () => {",
  '  expect(await pong(server.url)).toBe(200);',
  '  await sleep(40);',
  '});',
  '',
].join('\n');

describe('call-site attribution', () => {
  let app: SampleApp;
  let discovery: Discovery;

  beforeAll(async () => {
    app = createSampleApp();
    app.write('src/ping.ts', PING_SOURCE);
    app.write('test/hooks.test.ts', HOOKS_TEST);
    app.write('test/concurrent.test.ts', CONCURRENT_TEST);
    // Measured durations of these tests can swap places on a loaded machine, so the order is checked on given ones.
    ({ discovery } = await discover(app, 'changed-lines', (test) => (test.name === 'pings late' ? 2 : 1)));
  }, TIMEOUT_MS);

  afterAll(() => app.cleanup());

  it('orders the tests by the durations it is given', () => {
    expect(siteAt(discovery, app, 'src/ping.ts', '/ping`')?.reachedBy.map((entry) => entry.durationMs)).toEqual([1, 2]);
  });

  it('attributes a call only to passing tests whose body made it, cheapest first, even when tests overlap', () => {
    expect(reachingTests(siteAt(discovery, app, 'src/ping.ts', '/ping`'))).toEqual([
      'test/hooks.test.ts > pings from its body',
      'test/concurrent.test.ts > pings late',
    ]);
    expect(reachingTests(siteAt(discovery, app, 'src/ping.ts', '/pong`'))).toEqual([
      'test/concurrent.test.ts > pongs early',
    ]);
  });

  it('counts calls from hooks as unattributed', () => {
    // One beforeAll call, then a beforeEach and an afterEach call around each of the three tests.
    expect(siteAt(discovery, app, 'src/ping.ts', '/ping`')?.unattributedCalls).toBe(7);
  });

  it('records an import-time call as a site that no test reaches', () => {
    const site = siteAt(discovery, app, 'src/ping.ts', '/warm');
    expect(site?.reachedBy).toEqual([]);
    expect(site?.unattributedCalls).toBeGreaterThanOrEqual(1);
  });
});

const RETRY_SOURCE = [
  'async function withRetry<T>(fn: () => Promise<T>, tries: number): Promise<T> {',
  '  let last: unknown;',
  '  for (let i = 0; i < tries; i++) {',
  '    try { return await fn(); } catch (error) { last = error; }',
  '  }',
  '  throw last;',
  '}',
  '',
  'export async function chargeWithRetry(api: string): Promise<string> {',
  '  return withRetry(async () => {',
  "    const res = await fetch(`${api}/charge2`, { method: 'POST', signal: AbortSignal.timeout(300) });",
  "    if (!res.ok) throw new Error('charge failed');",
  "    return 'paid';",
  '  }, 3);',
  '}',
  '',
  'export class PaymentClient {',
  '  refund(api: string): Promise<number> {',
  '    return withRetry(async () => (await fetch(`${api}/refund`)).status, 1);',
  '  }',
  '}',
  '',
  'export const ship = async (api: string): Promise<number> => (await fetch(`${api}/ship`)).status;',
  '',
  'async function fetchWithRetry(url: string): Promise<number> {',
  '  return (await fetch(url)).status;',
  '}',
  '',
  'export function track(api: string): Promise<number> {',
  '  return fetchWithRetry(`${api}/track`);',
  '}',
  '',
  "export const warmed = withRetry(async () => fetch('http://127.0.0.1:1/warm'), 1).catch(() => undefined);",
  '',
].join('\n');

const RETRY_TEST = [
  "import { afterAll, beforeAll, expect, it } from 'vitest';",
  "import { chargeWithRetry, PaymentClient, ship, track } from '../src/retry.js';",
  "import { startServer, type TestServer } from './helpers/server.js';",
  '',
  'let server: TestServer;',
  '',
  'beforeAll(async () => {',
  '  server = await startServer({',
  "    'POST /charge2': { status: 500, body: null },",
  "    'GET /refund': { body: null },",
  "    'GET /ship': { body: null },",
  "    'GET /track': { body: null },",
  '  });',
  '});',
  'afterAll(() => server.close());',
  '',
  "it('retries the charge', async () => {",
  "  await expect(chargeWithRetry(server.url)).rejects.toThrow('charge failed');",
  '});',
  '',
  "it('refunds, ships and tracks', async () => {",
  '  expect(await new PaymentClient().refund(server.url)).toBe(200);',
  '  expect(await ship(server.url)).toBe(200);',
  '  expect(await track(server.url)).toBe(200);',
  '});',
  '',
].join('\n');

describe('call-site naming', () => {
  let app: SampleApp;
  let discovery: Discovery;

  beforeAll(async () => {
    app = createSampleApp();
    app.write('src/retry.ts', RETRY_SOURCE);
    app.write('test/retry.test.ts', RETRY_TEST);
    ({ discovery } = await discover(app, 'changed-lines'));
  }, TIMEOUT_MS);

  afterAll(() => app.cleanup());

  function named(snippet: string): [string | null | undefined, readonly string[] | undefined] {
    const site = siteAt(discovery, app, 'src/retry.ts', snippet);
    return [site?.functionName, site?.reachedFrom];
  }

  it('names a call in a callback after the function around it, on every retry', () => {
    expect(named('/charge2`')).toEqual(['chargeWithRetry', ['src/retry.ts chargeWithRetry']]);
    const site = siteAt(discovery, app, 'src/retry.ts', '/charge2`');
    expect(site?.reachedBy.map(({ calls, reachedFrom }) => [calls, reachedFrom])).toEqual([[3, ['src/retry.ts chargeWithRetry']]]);
  });

  it('keeps the name the stack gives the containing function', () => {
    expect(named('/refund`')).toEqual(['PaymentClient.refund', ['src/retry.ts PaymentClient.refund']]);
    expect(named('/ship`')).toEqual(['ship', ['src/retry.ts ship']]);
  });

  it('names a call written in a helper after the helper', () => {
    expect(named('fetch(url)')).toEqual(['fetchWithRetry', ['src/retry.ts fetchWithRetry']]);
  });

  it('gives a top-level callback no name rather than the name of the helper that runs it', () => {
    const line = app.lineOf('src/retry.ts', '/warm');
    expect(named('/warm')).toEqual([null, [`src/retry.ts:${line}`]]);
  });
});

const SHAPES_SOURCE = [
  "export const host = { url: '' };",
  'const flag: boolean = true;',
  "const given: ((url: string) => Promise<Response>) | undefined = undefined;",
  'const other = async (url: string): Promise<Response> => new Response(url);',
  '',
  'export const cond = flag ? async (url: string) => fetch(`${url}/cond`) : other;',
  'export const coalesced = given ?? (async (url: string) => fetch(`${url}/coalesced`));',
  'export const asserted = (async (url: string) => fetch(`${url}/asserted`))!;',
  '',
  'export class Field {',
  '  ready = fetch(`${host.url}/field`);',
  '}',
  '',
  'export function defineStat(): unknown {',
  '  class Stat {',
  '    static {',
  '      void fetch(`${host.url}/static`);',
  '    }',
  '  }',
  '  return Stat;',
  '}',
  '',
  'export async function viaGenerated(load: (url: string) => Promise<unknown>): Promise<unknown> {',
  '  return load(host.url);',
  '}',
  '',
].join('\n');

const WIDGET_SOURCE = [
  '<template><div/></template>',
  '<script>',
  'export async function loadWidget(url) {',
  '  return (await fetch(`${url}/widget`)).status;',
  '}',
  '</script>',
  '',
].join('\n');

const VUE_CONFIG = [
  "import { defineConfig } from 'vitest/config';",
  '',
  'export default defineConfig({',
  '  plugins: [{',
  "    name: 'script-only-vue',",
  '    transform(code: string, id: string) {',
  "      if (!id.endsWith('.vue')) return;",
  "      const lines = code.split('\\n');",
  "      return { code: lines.map((line) => (line.startsWith('<') ? '' : line)).join('\\n'), map: null };",
  '    },',
  '  }],',
  "  test: { include: ['test/**/*.test.ts'] },",
  '});',
  '',
].join('\n');

const SHAPES_TEST = [
  "import fs from 'node:fs';",
  "import { afterAll, beforeAll, expect, it } from 'vitest';",
  "import { asserted, coalesced, cond, defineStat, Field, host, viaGenerated } from '../src/shapes.js';",
  "import { loadWidget } from '../src/widget.vue';",
  "import { startServer, type TestServer } from './helpers/server.js';",
  '',
  'let server: TestServer;',
  '',
  'beforeAll(async () => {',
  '  server = await startServer({});',
  '  host.url = server.url;',
  '});',
  'afterAll(() => server.close());',
  '',
  "it('calls every shape', async () => {",
  '  await cond(server.url);',
  '  await coalesced(server.url);',
  '  await asserted(server.url);',
  '  await new Field().ready;',
  '  defineStat();',
  '  expect(await viaGenerated(loadWidget)).toBe(404);',
  '});',
  '',
  "it('calls through a module it deletes', async () => {",
  "  const file = new URL('../src/generated.ts', import.meta.url);",
  "  fs.writeFileSync(file, 'export async function generated(url: string) {\\n  return (await fetch(`${url}/generated`)).status;\\n}\\n');",
  '  try {',
  "    const name = '../src/generated.js';",
  '    const module = await import(/* @vite-ignore */ name);',
  '    expect(await viaGenerated(module.generated)).toBe(404);',
  '  } finally {',
  '    fs.rmSync(file);',
  '  }',
  '});',
  '',
].join('\n');

describe('call-site naming of other shapes', () => {
  let app: SampleApp;
  let discovery: Discovery;

  beforeAll(async () => {
    app = createSampleApp();
    app.write('vitest.config.ts', VUE_CONFIG);
    app.write('src/shapes.ts', SHAPES_SOURCE);
    app.write('src/widget.vue', WIDGET_SOURCE);
    app.write('test/shapes.test.ts', SHAPES_TEST);
    ({ discovery } = await discover(app, 'changed-lines'));
  }, TIMEOUT_MS);

  afterAll(() => app.cleanup());

  function nameAt(file: string, line: number): string | null | undefined {
    return discovery.sites.find((site) => site.file === file && site.line === line)?.functionName;
  }

  const shape = (snippet: string) => nameAt('src/shapes.ts', app.lineOf('src/shapes.ts', snippet));

  it('names a file that is gone by its stack', () => {
    expect(discovery.status).toBe('completed');
    expect(nameAt('src/generated.ts', 2)).toBe('generated');
  });

  it('names a file that is not JavaScript or TypeScript by its stack', () => {
    expect(nameAt('src/widget.vue', 4)).toBe('loadWidget');
  });

  it('keeps the name the stack gives a function its source does not name', () => {
    expect([shape('/cond`'), shape('/coalesced`'), shape('/asserted`')]).toEqual(['cond', 'coalesced', 'asserted']);
  });

  it('keeps the name of a class initializer', () => {
    expect([shape('/field`'), shape('/static`')]).toEqual(['Field.<instance_members_initializer>', 'Stat.<static_initializer>']);
  });
});

const QUEUE_SOURCE = [
  'class Queue {',
  '  readonly list: (() => Promise<unknown>)[];',
  '  constructor(readonly task: () => Promise<unknown>) {',
  '    this.list = [task];',
  '  }',
  '  run(): Promise<unknown> {',
  '    return this.task();',
  '  }',
  '  first(): Promise<unknown> {',
  '    return this.list[0]!();',
  '  }',
  '}',
  '',
  'function withContext<T>(f: () => T): T {',
  '  return f.call({ a: 1 });',
  '}',
  '',
  'export function chargeQueue(u: string): Promise<unknown> {',
  '  return new Queue(async () => fetch(`${u}/queue`)).run();',
  '}',
  '',
  'export function chargeList(u: string): Promise<unknown> {',
  '  return new Queue(async () => fetch(`${u}/list`)).first();',
  '}',
  '',
  'export function chargeContext(u: string): Promise<unknown> {',
  '  return withContext(async () => fetch(`${u}/context`));',
  '}',
  '',
  'class Base {',
  '  load(u: string, first: boolean): Promise<unknown> {',
  '    if (first) return fetch(`${u}/users`);',
  '    return fetch(`${u}/orders`);',
  '  }',
  '}',
  '',
  'export class Users extends Base {}',
  'export class Orders extends Base {}',
  '',
].join('\n');

const QUEUE_TEST = [
  "import { afterAll, beforeAll, it } from 'vitest';",
  "import { chargeContext, chargeList, chargeQueue, Orders, Users } from '../src/queue.js';",
  "import { startServer, type TestServer } from './helpers/server.js';",
  '',
  'let server: TestServer;',
  '',
  'beforeAll(async () => {',
  '  server = await startServer({});',
  '});',
  'afterAll(() => server.close());',
  '',
  "it('charges', async () => {",
  '  await chargeQueue(server.url);',
  '  await chargeList(server.url);',
  '  await chargeContext(server.url);',
  '  await new Users().load(server.url, true);',
  '  await new Orders().load(server.url, false);',
  '});',
  '',
].join('\n');

describe('call-site naming of callbacks and shared methods', () => {
  let app: SampleApp;
  let discovery: Discovery;

  beforeAll(async () => {
    app = createSampleApp();
    app.write('src/queue.ts', QUEUE_SOURCE);
    app.write('test/queue.test.ts', QUEUE_TEST);
    ({ discovery } = await discover(app, 'changed-lines'));
  }, TIMEOUT_MS);

  afterAll(() => app.cleanup());

  function named(snippet: string): [string | null | undefined, readonly string[] | undefined] {
    const site = siteAt(discovery, app, 'src/queue.ts', snippet);
    return [site?.functionName, site?.reachedFrom];
  }

  it.each([
    ['this.task()', '/queue`', 'chargeQueue'],
    ['this.list[0]()', '/list`', 'chargeList'],
    ['f.call(obj)', '/context`', 'chargeContext'],
  ])('names a callback run as %s after the function around it', (_, snippet, name) => {
    expect(named(snippet)).toEqual([name, [`src/queue.ts ${name}`]]);
  });

  it('names a method two classes share after the class each site was called on', () => {
    expect(named('/users`')).toEqual(['Users.load', ['src/queue.ts Users.load']]);
    expect(named('/orders`')).toEqual(['Orders.load', ['src/queue.ts Orders.load']]);
  });
});

describe('call-site discovery through a wrapper', () => {
  let app: SampleApp;
  let discovery: Discovery;

  beforeAll(async () => {
    app = createSampleApp();
    addWrapperModule(app);
    ({ discovery } = await discover(app, 'changed-lines'));
  }, TIMEOUT_MS);

  afterAll(() => app.cleanup());

  it('finds the unchanged wrapper a changed function calls, keyed by its own fetch, with the changed caller', () => {
    expect(discovery.status).toBe('completed');
    const site = siteAt(discovery, app, 'src/http-client.ts', 'await fetch(');
    expect(site).toMatchObject({
      file: 'src/http-client.ts',
      functionName: 'getJson',
      scopeKind: 'changed',
      reachedFrom: ['src/statuses.ts getStatuses'],
    });
    expect(discovery.sites).toHaveLength(1);
  });

  it('counts only the tests that reach the wrapper through the changed function', () => {
    const site = siteAt(discovery, app, 'src/http-client.ts', 'await fetch(');
    expect(site?.reachedBy.map(({ test, calls, reachedFrom }) => [test.name, calls, reachedFrom])).toEqual([
      ['loads statuses and places', 1, ['src/statuses.ts getStatuses']],
    ]);
    expect(discovery.outOfScopeSites).toBe(0);
  });
});

describe('call-site discovery for a file no test imports', () => {
  it(
    'completes with no site',
    async () => {
      const app = createSampleApp();
      try {
        app.write('src/fraud.ts', 'export const isFraud = (cents: number) => cents > 10000;\n');
        app.commit('Add a fraud check');
        const { discovery } = await discover(app, 'changed-lines');
        expect(discovery).toMatchObject({ status: 'completed', statusReason: null, sites: [] });
      } finally {
        app.cleanup();
      }
    },
    TIMEOUT_MS,
  );
});

describe('call-site discovery preconditions', () => {
  it('does not run anything when the scope is empty', async () => {
    const neverLoaded = new Proxy({}, {
      get() {
        throw new Error('vitest must not be started for an empty scope');
      },
    }) as typeof vitestNode;
    const discovery = await discoverCallSites({
      targetRoot: process.cwd(),
      configFile: 'vitest.config.ts',
      ranges: [],
      vitestNode: neverLoaded,
    });
    expect(discovery).toEqual({
      status: 'completed',
      statusReason: null,
      budgetExhausted: false,
      sites: [],
      outOfScopeSites: 0,
      conflicts: [],
    });
  });

  it(
    'is inconclusive when fetch was patched before the tests loaded',
    async () => {
      const app = createSampleApp();
      try {
        history.clientChanges(app);
        app.write('patch-fetch.mjs', 'globalThis.fetch = () => Promise.resolve(new Response(null));\n');
        const preload = pathToFileURL(path.join(app.dir, 'patch-fetch.mjs')).href;
        app.write(
          'vitest.config.ts',
          [
            "import { defineConfig } from 'vitest/config';",
            '',
            'export default defineConfig({',
            `  test: { include: ['test/**/*.test.ts'], execArgv: ['--import', ${JSON.stringify(preload)}] },`,
            '});',
            '',
          ].join('\n'),
        );
        app.commit('Preload a fetch replacement');
        const { discovery } = await discover(app, 'changed-lines');
        expect(discovery.status).toBe('inconclusive');
        expect(discovery.statusReason).toContain('fetch');
        expect(discovery.sites).toEqual([]);
      } finally {
        app.cleanup();
      }
    },
    TIMEOUT_MS,
  );
});

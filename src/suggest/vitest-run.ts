import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { killTree } from '../stryker-adapter/process.js';
import type { Workspace } from './workspace.js';

export interface TestOutcomeReport {
  readonly name: string;
  readonly passed: boolean;
  readonly message: string;
}

export interface FileRun {
  readonly timedOut: boolean;
  /** null when no test file was collected. */
  readonly file: { readonly message: string; readonly tests: readonly TestOutcomeReport[] } | null;
  /** The tail of what the run printed. */
  readonly output: string;
}

interface Report {
  readonly testResults: readonly {
    readonly message: string;
    readonly assertionResults: readonly { readonly status: string; readonly title: string; readonly failureMessages?: readonly string[] }[];
  }[];
}

export function firstLine(text: string): string {
  return (
    text
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line !== '') ?? text
  );
}

function vitestEntry(workspace: Workspace): string {
  const manifest = createRequire(path.join(workspace.targetRoot, 'package.json')).resolve('vitest/package.json');
  return path.join(path.dirname(manifest), 'vitest.mjs');
}

/** Runs one test file of the workspace copy in a plain Vitest process, stopped after timeoutMs. */
export function runTestFile(workspace: Workspace, testFile: string, timeoutMs: number): Promise<FileRun> {
  const report = path.join(workspace.root, `.bruise-probe-report-${randomUUID()}.json`);
  const relative = path.relative(workspace.targetRoot, testFile).split(path.sep).join('/');
  const args = ['run', relative, '--reporter=json', `--outputFile=${report}`, '--passWithNoTests=false'];
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [vitestEntry(workspace), ...args], {
      cwd: workspace.targetRoot,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, CI: '1', NO_COLOR: '1', FORCE_COLOR: '0' },
    });
    let output = '';
    let timedOut = false;
    child.stdout.on('data', (chunk: Buffer) => (output = (output + chunk.toString('utf8')).slice(-6000)));
    child.stderr.on('data', (chunk: Buffer) => (output = (output + chunk.toString('utf8')).slice(-6000)));
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    child.on('close', () => {
      clearTimeout(timer);
      const parsed = fs.existsSync(report) ? (JSON.parse(fs.readFileSync(report, 'utf8')) as Report) : null;
      fs.rmSync(report, { force: true });
      const file = parsed?.testResults[0];
      resolve({
        timedOut,
        output,
        file:
          file === undefined
            ? null
            : {
                message: file.message,
                tests: file.assertionResults.map((entry) => ({
                  name: entry.title,
                  passed: entry.status === 'passed',
                  message: firstLine(entry.failureMessages?.[0] ?? ''),
                })),
              },
      });
    });
  });
}

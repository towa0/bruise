import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { claimSandboxRoot, clearSandboxes, removeTree } from '../../src/core/index.js';

let target: string;

beforeEach(() => {
  target = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'bruise-sandbox-'));
});

afterEach(() => {
  removeTree(target);
});

const root = (): string => path.join(target, '.bruise-stryker');

function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', '']);
  if (child.pid === undefined) throw new Error('no pid');
  return child.pid;
}

it('creates a git-ignored folder owned by this process and removes it on release', () => {
  const claimed = claimSandboxRoot(target);
  expect(claimed.dir).toBe(root());
  expect(fs.readFileSync(path.join(root(), '.gitignore'), 'utf8')).toBe('*\n');
  expect(fs.readFileSync(path.join(root(), 'owner'), 'utf8').trim()).toBe(String(process.pid));
  fs.mkdirSync(path.join(root(), 'sandbox-a'));
  claimed.release();
  expect(fs.existsSync(root())).toBe(false);
  claimed.release();
});

it('clears the sandboxes and keeps the folder, its ignore file and its owner', () => {
  const claimed = claimSandboxRoot(target);
  fs.mkdirSync(path.join(root(), 'sandbox-a'));
  fs.writeFileSync(path.join(root(), 'sandbox-a', 'copy.ts'), 'export {};\n');
  clearSandboxes(claimed);
  expect(fs.readdirSync(root()).sort()).toEqual(['.gitignore', 'owner']);
  claimed.release();
});

it('replaces what a crashed run left behind', () => {
  fs.mkdirSync(path.join(root(), 'sandbox-old'), { recursive: true });
  fs.writeFileSync(path.join(root(), 'owner'), `${String(deadPid())}\n`);
  const claimed = claimSandboxRoot(target);
  expect(fs.readdirSync(root()).sort()).toEqual(['.gitignore', 'owner']);
  claimed.release();
});

it('replaces a folder that a crash left before it had an owner', () => {
  fs.mkdirSync(path.join(root(), 'sandbox-old'), { recursive: true });
  claimSandboxRoot(target).release();
  expect(fs.existsSync(root())).toBe(false);
});

it('refuses a folder whose owner is another running process, and leaves it alone', () => {
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    fs.mkdirSync(path.join(root(), 'sandbox-live'), { recursive: true });
    fs.writeFileSync(path.join(root(), 'owner'), `${String(other.pid)}\n`);
    expect(() => claimSandboxRoot(target)).toThrow(/another bruise run/);
    expect(fs.existsSync(path.join(root(), 'sandbox-live'))).toBe(true);
  } finally {
    other.kill();
  }
});

it('refuses a folder of that name that holds something bruise did not put there', () => {
  fs.mkdirSync(root());
  fs.writeFileSync(path.join(root(), 'notes.md'), 'mine\n');
  expect(() => claimSandboxRoot(target)).toThrow(/was not created by bruise/);
  expect(fs.readFileSync(path.join(root(), 'notes.md'), 'utf8')).toBe('mine\n');
});

it('removes the folder from an exit handler when the process ends without releasing it', () => {
  const before = new Set(process.listeners('exit'));
  const claimed = claimSandboxRoot(target);
  const added = process.listeners('exit').filter((listener) => !before.has(listener));
  expect(added).toHaveLength(1);
  added[0]?.(0);
  expect(fs.existsSync(root())).toBe(false);
  claimed.release();
  expect(process.listeners('exit').filter((listener) => !before.has(listener))).toHaveLength(0);
});

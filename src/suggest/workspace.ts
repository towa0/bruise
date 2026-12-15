import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { isProcessAlive, removeTree, SANDBOX_ROOT_NAME, WORK_DIR_NAME } from '../core/index.js';
import type { Refusal } from './types.js';

const NOT_COPIED = new Set(['node_modules', '.git', WORK_DIR_NAME, SANDBOX_ROOT_NAME, '.stryker-tmp', 'dist', 'coverage']);
const WORKSPACE_PREFIX = 'bruise-suggest-';

export interface Workspace {
  /** Real path of the copy of the repository. */
  readonly root: string;
  /** Where the target is in the copy; the repository root itself when the target is the repository. */
  readonly targetRoot: string;
  dispose(): void;
}

export interface WorkspaceRequest {
  /** Real path of the repository the target is in. */
  readonly repoRoot: string;
  /** Real path of the target; the repository root or a folder inside it. */
  readonly targetRoot: string;
  /** Where copies are made; the OS temp dir when omitted. */
  readonly tempParent?: string;
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function link(target: string, at: string): void {
  fs.symlinkSync(target, at, 'junction');
}

function nodeModulesDirs(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.name === 'node_modules') return [full];
    return entry.isDirectory() && !NOT_COPIED.has(entry.name) ? nodeModulesDirs(full) : [];
  });
}

/** Where a link inside the repository points in the copy; null for an entry that does not point into the repository. */
function retargeted(entry: string, repoRoot: string, copyRoot: string): string | null {
  if (!fs.lstatSync(entry).isSymbolicLink()) return null;
  const real = fs.realpathSync(entry);
  return isInside(repoRoot, real) ? path.join(copyRoot, path.relative(repoRoot, real)) : null;
}

function needsRebuild(dir: string, repoRoot: string, copyRoot: string): boolean {
  return fs.readdirSync(dir, { withFileTypes: true }).some((entry) => {
    const full = path.join(dir, entry.name);
    if (retargeted(full, repoRoot, copyRoot) !== null) return true;
    return entry.isDirectory() && entry.name.startsWith('@') && needsRebuild(full, repoRoot, copyRoot);
  });
}

/**
 * Links a node_modules folder into the copy. One link serves a folder that points nowhere into the repository;
 * otherwise the folder is rebuilt entry by entry so that a workspace package resolves to the copy's own files,
 * where a mutant lives, and not to the original's.
 */
function linkDir(source: string, dest: string, repoRoot: string, copyRoot: string): void {
  if (!needsRebuild(source, repoRoot, copyRoot)) {
    link(fs.realpathSync(source), dest);
    return;
  }
  fs.mkdirSync(dest);
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(dest, entry.name);
    const moved = retargeted(from, repoRoot, copyRoot);
    if (moved !== null) link(moved, to);
    else if (entry.isDirectory() && !fs.lstatSync(from).isSymbolicLink()) linkDir(from, to, repoRoot, copyRoot);
    else if (fs.statSync(from).isDirectory()) link(fs.realpathSync(from), to);
    else fs.copyFileSync(from, to);
  }
}

function isLink(entry: string): boolean {
  return fs.lstatSync(entry).isSymbolicLink();
}

/**
 * Recreates the links of the source tree, which the copy leaves out because creating a directory symlink can need
 * a privilege on Windows. A folder link keeps pointing outside the copy, which the resolution guard then reports,
 * or into the copy when it pointed into the repository; a file link becomes a copy of the file.
 */
function copyLinks(dir: string, repoRoot: string, copyRoot: string): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (NOT_COPIED.has(entry.name)) continue;
    const from = path.join(dir, entry.name);
    const to = path.join(copyRoot, path.relative(repoRoot, from));
    if (!isLink(from)) {
      if (entry.isDirectory()) copyLinks(from, repoRoot, copyRoot);
      continue;
    }
    const real = fs.realpathSync(from);
    if (fs.statSync(real).isDirectory()) link(isInside(repoRoot, real) ? path.join(copyRoot, path.relative(repoRoot, real)) : real, to);
    else fs.copyFileSync(real, to);
  }
}

function removeAbandoned(tempParent: string): void {
  for (const entry of fs.readdirSync(tempParent)) {
    if (!entry.startsWith(WORKSPACE_PREFIX)) continue;
    const pid = Number(entry.slice(WORKSPACE_PREFIX.length).split('-')[0]);
    if (Number.isInteger(pid) && pid !== process.pid && !isProcessAlive(pid)) removeTree(path.join(tempParent, entry));
  }
}

/**
 * A copy of the repository in the OS temp dir. node_modules, .git, bruise's own folders and build output are not
 * copied; each node_modules is linked. What a crashed run left is removed first, and the copy is removed on dispose
 * and when the process exits.
 */
export function createWorkspace(request: WorkspaceRequest): Workspace {
  const tempParent = request.tempParent ?? fs.realpathSync.native(os.tmpdir());
  removeAbandoned(tempParent);
  const dir = path.join(tempParent, `${WORKSPACE_PREFIX}${String(process.pid)}-${randomUUID()}`);
  const root = path.join(dir, 'repo');
  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    process.removeListener('exit', dispose);
    removeTree(dir);
  };
  process.once('exit', dispose);
  try {
    fs.mkdirSync(root, { recursive: true });
    fs.cpSync(request.repoRoot, root, { recursive: true, filter: (source) => !NOT_COPIED.has(path.basename(source)) && !isLink(source) });
    copyLinks(request.repoRoot, request.repoRoot, root);
    for (const modules of nodeModulesDirs(request.repoRoot)) {
      linkDir(modules, path.join(root, path.relative(request.repoRoot, modules)), request.repoRoot, root);
    }
  } catch (error) {
    dispose();
    throw error;
  }
  return { root, targetRoot: path.join(root, path.relative(request.repoRoot, request.targetRoot)), dispose };
}

const TYPESCRIPT_SOURCE = /\.(?:[cm]?js|jsx)$/;

function sourceCandidates(file: string): string[] {
  const stem = file.replace(TYPESCRIPT_SOURCE, '');
  return [file, ...['.ts', '.tsx', '.mts', '.cts'].map((extension) => `${stem}${extension}`), ...['.ts', '.tsx', '.mts', '.cts'].map((extension) => `${file}${extension}`)];
}

function resolveSpecifier(importer: string, specifier: string): string | null {
  if (specifier.startsWith('.') || path.isAbsolute(specifier)) {
    const base = path.resolve(path.dirname(importer), specifier);
    return sourceCandidates(base).find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile()) ?? null;
  }
  try {
    return createRequire(importer).resolve(specifier);
  } catch {
    return null;
  }
}

export type Resolved = { readonly file: string } | Refusal;

/**
 * Resolves what a test file at importerRel in the copy imports as specifier and confirms the real path is inside
 * the copy. A module that resolves outside would run the original's code, so a mutant in the copy would never be seen.
 */
export function resolveInWorkspace(workspace: Workspace, importerRel: string, specifier: string): Resolved {
  const resolved = resolveSpecifier(path.join(workspace.root, importerRel), specifier);
  if (resolved === null) return { refused: 'project-module-fails-to-load', detail: `${specifier} does not resolve from ${importerRel}` };
  const real = fs.realpathSync(resolved);
  if (!isInside(fs.realpathSync(workspace.root), real)) {
    return { refused: 'module-outside-workspace', detail: `${specifier} resolves to ${real}` };
  }
  return { file: real };
}

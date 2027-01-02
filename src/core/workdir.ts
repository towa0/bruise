import fs from 'node:fs';
import path from 'node:path';

export const WORK_DIR_NAME = '.bruise';

/**
 * Stryker rewrites a tsconfig's relative extends and references on the assumption that its sandbox sits
 * two folders below the project root, as in .stryker-tmp/sandbox-x; one folder of its own keeps that depth.
 */
export const SANDBOX_ROOT_NAME = '.bruise-stryker';
const SANDBOX_PREFIX = 'sandbox-';
const OWNER_FILE = 'owner';

/** Creates the one directory bruise may write to in a target, hidden from the target's git status. */
export function ensureWorkDir(targetRoot: string): string {
  const workDir = path.join(targetRoot, WORK_DIR_NAME);
  fs.mkdirSync(workDir, { recursive: true });
  const ignoreFile = path.join(workDir, '.gitignore');
  if (!fs.existsSync(ignoreFile)) fs.writeFileSync(ignoreFile, '*\n');
  return workDir;
}

function removeLink(target: string): void {
  try {
    fs.unlinkSync(target);
  } catch {
    // Windows removes a directory junction with rmdir; neither call follows the link.
    fs.rmdirSync(target);
  }
}

// Node ignores maxRetries on a non-recursive rmdirSync, and on Node 22 a recursive one does not retry EBUSY either.
function removeEmptyDir(target: string): void {
  for (let attempt = 1; ; attempt++) {
    try {
      fs.rmdirSync(target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt > 5 || (code !== 'EBUSY' && code !== 'EPERM' && code !== 'ENOTEMPTY')) throw error;
      // Synchronous because removeTree also runs in a process exit handler.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt * 50);
    }
  }
}

/** Deletes a directory tree without ever descending into a symlink or junction. */
export function removeTree(target: string): void {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (stat === undefined) return;
  if (stat.isSymbolicLink()) {
    removeLink(target);
    return;
  }
  if (!stat.isDirectory()) {
    fs.rmSync(target, { force: true, maxRetries: 5, retryDelay: 50 });
    return;
  }
  for (const entry of fs.readdirSync(target)) removeTree(path.join(target, entry));
  removeEmptyDir(target);
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export interface SandboxRoot {
  readonly dir: string;
  release(): void;
}

function ownerOf(root: string): number | null {
  try {
    const pid = Number(fs.readFileSync(path.join(root, OWNER_FILE), 'utf8').trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function isOnlyBruiseContent(root: string): boolean {
  return fs.readdirSync(root).every((entry) => entry === '.gitignore' || entry === OWNER_FILE || entry.startsWith(SANDBOX_PREFIX));
}

/**
 * Creates the folder Stryker puts its sandboxes in, git-ignored and marked with the owning process.
 * What an earlier run left behind is removed unless its owner is still running.
 */
export function claimSandboxRoot(targetRoot: string): SandboxRoot {
  const dir = path.join(targetRoot, SANDBOX_ROOT_NAME);
  if (fs.existsSync(dir)) {
    const owner = ownerOf(dir);
    if (owner !== null && owner !== process.pid && isProcessAlive(owner)) {
      throw new Error(`another bruise run (process ${String(owner)}) is using ${dir}; wait for it to finish`);
    }
    if (owner === null && !isOnlyBruiseContent(dir)) {
      throw new Error(`${dir} exists and was not created by bruise; remove or rename it`);
    }
    removeTree(dir);
  }
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, OWNER_FILE), `${String(process.pid)}\n`);
  fs.writeFileSync(path.join(dir, '.gitignore'), '*\n');
  const release = (): void => {
    process.removeListener('exit', release);
    removeTree(dir);
  };
  process.once('exit', release);
  return { dir, release };
}

/** Removes the sandboxes Stryker left in the folder, which a killed run never cleans up; the folder stays. */
export function clearSandboxes(root: SandboxRoot): void {
  for (const entry of fs.readdirSync(root.dir)) {
    if (entry.startsWith(SANDBOX_PREFIX)) removeTree(path.join(root.dir, entry));
  }
}

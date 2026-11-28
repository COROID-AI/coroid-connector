import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

const hasCode = (error: unknown, code: string): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  error.code === code;

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return hasCode(error, 'EPERM');
  }
}

// Undefined is an absent file. Null is an existing lock with a damaged PID.
function holder(file: string): number | null | undefined {
  try {
    const pid = Number(readFileSync(file, 'utf8').trim());
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  }
}

export function lockStatus(file: string): {
  locked: boolean;
  pid: number | null;
} {
  const pid = holder(file) ?? null;
  return { locked: pid !== null && running(pid), pid };
}

type Lock = { release(): void };

function claim(file: string): Lock | null {
  try {
    writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (hasCode(error, 'EEXIST')) return null;
    throw error;
  }
  let released = false;
  return {
    release() {
      if (!released && holder(file) === process.pid)
        rmSync(file, { force: true });
      released = true;
    },
  };
}

function anotherStarter(
  directory: string,
  prefix: string,
  mine: string
): boolean {
  for (const name of readdirSync(directory)) {
    if (name === mine || !name.startsWith(prefix)) continue;
    const suffix = name.slice(prefix.length);
    const match = /^(\d+)-[A-Za-z0-9]{6}$/.exec(suffix);
    if (!match) continue;
    const pid = Number(match[1]);
    if (running(pid)) return true;
    // Only these empty, uniquely named directories are ours. A starter can exit
    // between the directory listing and this removal.
    try {
      rmdirSync(join(directory, name));
    } catch (error) {
      if (!hasCode(error, 'ENOENT') && !hasCode(error, 'ENOTEMPTY'))
        throw error;
    }
  }
  return false;
}

/**
 * New locks have the same PID-file format earlier connectors inspect.
 * Announce the acquisition before touching that file. A live peer can still
 * claim an absent lock, but cannot unlink a stale one while we are doing so.
 */
export function holdLock(file: string): Lock | null {
  const directory = dirname(file);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const prefix = '.' + basename(file) + '.starting-';
  const marker = mkdtempSync(join(directory, prefix + process.pid + '-'));
  try {
    const held = claim(file);
    if (held) return held;
    const previous = holder(file);
    if (previous === undefined) return claim(file);
    if (previous !== null && running(previous)) return null;
    if (anotherStarter(directory, prefix, basename(marker))) return null;
    // A holder can finish writing its PID or release its lock during our check.
    if (holder(file) === previous) rmSync(file, { force: true });
    return claim(file);
  } finally {
    rmdirSync(marker);
  }
}

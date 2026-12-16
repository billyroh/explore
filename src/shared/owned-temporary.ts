import { lstatSync, readdirSync, rmSync } from "node:fs";
import { lstat, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Temporary directories Explore creates under the system temporary directory and may remove again after a run that
 * could not (a second Ctrl+C, a SIGKILL): the web export, the browser's profile and host token, and a local review's
 * checkouts and outputs. Each is named `<kind>-<pid>-<random>`, so it is told apart from anything else by its name, and
 * the process that made it by the pid in that name.
 */
export const OWNED_TEMPORARY_KINDS = ["explore-web", "expo-explore-browser", "expo-explore-review"] as const;
export type OwnedTemporaryKind = typeof OWNED_TEMPORARY_KINDS[number];

/** How old an owned directory of a process that has ended must be before a later run removes it. */
export const STALE_TEMPORARY_AGE_MS = 24 * 60 * 60_000;

/** mkdtemp's random suffix: six letters or digits. */
const SUFFIX = "[A-Za-z0-9]{6}";

/** A new owned temporary directory of this process, by its real path. */
export async function ownedTemporaryDirectory(kind: OwnedTemporaryKind): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), `${kind}-${process.pid}-`)));
}

/** The kind and creating process of an owned directory's name; `pid` is undefined for one named before the pid was. */
export function ownedTemporaryName(name: string, kinds: readonly OwnedTemporaryKind[] = OWNED_TEMPORARY_KINDS): { kind: OwnedTemporaryKind; pid?: number } | undefined {
  for (const kind of kinds) {
    const match = new RegExp(`^${kind}-(?:(\\d+)-)?${SUFFIX}$`).exec(name);
    if (match) return { kind, ...(match[1] ? { pid: Number(match[1]) } : {}) };
  }
  return undefined;
}

function running(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  // EPERM: the process exists but belongs to someone else.
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/**
 * Removes this process's own directories of the given kinds now, synchronously: for a second Ctrl+C, which exits
 * before any asynchronous cleanup could run. Returns what it removed.
 */
export function removeOwnTemporaryDirectoriesSync(kinds: readonly OwnedTemporaryKind[], root = tmpdir()): string[] {
  const removed: string[] = [];
  let names: string[];
  try { names = readdirSync(root); } catch { return removed; }
  for (const name of names) {
    if (ownedTemporaryName(name, kinds)?.pid !== process.pid) continue;
    const path = join(root, name);
    try {
      if (!lstatSync(path).isDirectory()) continue;
      rmSync(path, { recursive: true, force: true });
      removed.push(path);
    } catch { /* What cannot be removed now, a later run's prune removes. */ }
  }
  return removed;
}

/**
 * The owned directories a run left behind: those of a process that has ended (or, named before the pid was, of any
 * process), last changed more than `maxAgeMs` ago. A running process's directories are never stale.
 */
export async function staleTemporaryDirectories(options: { kinds?: readonly OwnedTemporaryKind[]; now?: number; maxAgeMs?: number; root?: string } = {}):
  Promise<{ path: string; kind: OwnedTemporaryKind }[]> {
  const root = await realpath(options.root ?? tmpdir());
  const now = options.now ?? Date.now(), maxAgeMs = options.maxAgeMs ?? STALE_TEMPORARY_AGE_MS;
  const stale: { path: string; kind: OwnedTemporaryKind }[] = [];
  for (const name of await readdir(root).catch(() => [] as string[])) {
    const owned = ownedTemporaryName(name, options.kinds);
    if (!owned || owned.pid === process.pid || (owned.pid !== undefined && running(owned.pid))) continue;
    const info = await lstat(join(root, name)).catch(() => undefined);
    if (!info?.isDirectory() || now - info.mtimeMs < maxAgeMs) continue;
    stale.push({ path: join(root, name), kind: owned.kind });
  }
  return stale;
}

/** Removes the stale owned directories; returns what it removed. */
export async function pruneStaleTemporaryDirectories(stale: readonly { path: string }[]): Promise<string[]> {
  const removed: string[] = [];
  for (const { path } of stale) {
    try { await rm(path, { recursive: true, force: true }); removed.push(path); } catch { /* Kept for the next run. */ }
  }
  return removed;
}

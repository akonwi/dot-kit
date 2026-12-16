// State shared by every session's instance of the plugin: one cache file, and
// a lease so only one instance at a time asks Linear. All instances run on the
// Kit server's machine, so a process ID identifies a lease holder.

import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type Status = "ok" | "auth_required" | "error";

export interface SharedState {
  version: 1;
  /** The latest attempt's outcome, or null before any attempt. */
  status: Status | null;
  /** Unread count of the latest success. */
  unread: number | null;
  hasMore: boolean;
  urlKey: string | null;
  lastAttemptAt: number | null;
  lastSuccessAt: number | null;
  /** No instance asks Linear before this time, unless the user refreshes. */
  nextAttemptAt: number;
  /** Consecutive failed attempts, for backoff. */
  failures: number;
  /** A short, secret-free description of the latest failure. */
  error: string | null;
}

export const EMPTY: SharedState = {
  version: 1,
  status: null,
  unread: null,
  hasMore: false,
  urlKey: null,
  lastAttemptAt: null,
  lastSuccessAt: null,
  nextAttemptAt: 0,
  failures: 0,
  error: null,
};

const LEASE_MS = 30_000;

export class SharedCache {
  private readonly statePath: string;

  constructor(readonly dir: string) {
    this.statePath = join(dir, "state.json");
  }

  read(): SharedState {
    const value = readJSON<Partial<SharedState>>(this.statePath);
    return value?.version === 1 ? { ...EMPTY, ...value } : { ...EMPTY };
  }

  write(state: SharedState): void {
    writeJSON(this.statePath, state);
  }

  /** Takes the inbox fetch lease, or returns null when a live instance holds it. */
  acquire(now: number): Lease | null {
    return acquireLease(join(this.dir, "fetch.lock"), now);
  }
}

/** Reads a JSON file, or null when it is missing or unreadable. */
export function readJSON<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

/** Replaces a JSON file atomically, private to the user. */
export function writeJSON(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  renameSync(temporary, path);
}

export function removeFile(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already gone.
  }
}

/** Takes the lease at lockPath, or returns null when a live instance holds it. */
export function acquireLease(lockPath: string, now: number): Lease | null {
  mkdirSync(dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = `${process.pid}-${Math.random().toString(36).slice(2)}`;
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      writeFileSync(fd, JSON.stringify({ pid: process.pid, token, expiresAt: now + LEASE_MS }));
      closeSync(fd);
      return new Lease(lockPath, token);
    } catch (error: any) {
      if (error?.code !== "EEXIST") throw error;
    }
    if (!abandoned(lockPath, now)) return null;
    removeFile(lockPath);
  }
  return null;
}

function abandoned(lockPath: string, now: number): boolean {
  try {
    const lock = JSON.parse(readFileSync(lockPath, "utf8"));
    return !(typeof lock.expiresAt === "number" && lock.expiresAt > now && alive(lock.pid));
  } catch {
    // Unreadable: being written, or corrupt. A corrupt lock expires by age.
    try {
      return Date.now() - statSync(lockPath).mtimeMs > LEASE_MS;
    } catch {
      return true;
    }
  }
}

export class Lease {
  private released = false;
  constructor(private readonly path: string, private readonly token: string) {}

  release(): void {
    if (this.released) return;
    this.released = true;
    try {
      if (JSON.parse(readFileSync(this.path, "utf8")).token === this.token) unlinkSync(this.path);
    } catch {
      // Already gone.
    }
  }
}

function alive(pid: unknown): boolean {
  if (typeof pid !== "number") return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error?.code === "EPERM";
  }
}

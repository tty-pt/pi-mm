import { mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import os from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const inProcessLocks = new Map<string, Promise<void>>();
const heldLockDirs = new AsyncLocalStorage<ReadonlySet<string>>();

export interface LockOptions {
  timeoutMs?: number;
  /** @deprecated Kernel flock releases instantaneously on process exit; kept for caller compatibility. */
  staleThresholdMs?: number;
}

export interface OsFileLockLease {
  filePath: string;
  release: () => Promise<void> | void;
}

interface SteleLockAddon {
  tryLockFile(path: string): object | null;
  unlockFile(handle: object): void;
  isFileLocked(path: string): boolean;
}

let cachedSteleAddon: SteleLockAddon | null | undefined;

function resolveStelePkgRootFromRequire(): string | null {
  try {
    const req = createRequire(import.meta.url);
    try {
      return dirname(req.resolve("@tty-pt/stele/package.json"));
    } catch {
      for (let d = dirname(req.resolve("@tty-pt/stele")), i = 0; i < 4; i++, d = dirname(d)) {
        if (existsSync(join(d, "package.json"))) return d;
      }
    }
  } catch { /* ignore */ }
  return null;
}

function loadSteleLockAddon(): SteleLockAddon | null {
  if (cachedSteleAddon !== undefined) return cachedSteleAddon;
  try {
    if (typeof process === "undefined" || typeof process.dlopen !== "function") {
      cachedSteleAddon = null;
      return null;
    }
    const here = dirname(fileURLToPath(import.meta.url));
    const cwd = process.cwd();
    const home = os.homedir();
    const baseKey = `${process.platform}-${process.arch}`;
    const keys = process.platform === "linux" ? [`${baseKey}-musl`, baseKey] : [baseKey];

    const pkgRoots = [
      resolvePath(here, "../../../../external/libstele/npm"),
      resolvePath(here, "../../stele"),
      resolvePath(here, "../node_modules/@tty-pt/stele"),
      resolvePath(here, "../../node_modules/@tty-pt/stele"),
      resolvePath(here, "../../../node_modules/@tty-pt/stele"),
      resolvePath(here, "../../../../node_modules/@tty-pt/stele"),
      resolvePath(here, "../../../../../node_modules/@tty-pt/stele"),
      resolvePath(cwd, "node_modules/@tty-pt/stele"),
      resolvePath(cwd, ".pi/agent/npm/node_modules/@tty-pt/stele"),
      resolvePath(cwd, ".pi/npm/node_modules/@tty-pt/stele"),
      resolvePath(cwd, ".pi/extensions/pi-mm/node_modules/@tty-pt/stele"),
      resolvePath(home, ".pi/agent/npm/node_modules/@tty-pt/stele"),
      resolvePath(home, ".pi/npm/node_modules/@tty-pt/stele"),
      resolvePath(home, "node_modules/@tty-pt/stele"),
    ];
    const reqRoot = resolveStelePkgRootFromRequire();
    if (reqRoot) pkgRoots.push(reqRoot);

    const candidates: string[] = [];
    for (const root of pkgRoots) {
      candidates.push(join(root, "build", "Release", "stele_node.node"));
      for (const key of keys) {
        candidates.push(
          join(root, "prebuilds", key, "stele.node"),
          join(root, "prebuilds", key, "stele_node.node"),
        );
      }
    }

    const dlopenFlags =
      os.constants?.dlopen &&
      typeof os.constants.dlopen.RTLD_NOW === "number" &&
      typeof os.constants.dlopen.RTLD_GLOBAL === "number"
        ? os.constants.dlopen.RTLD_NOW | os.constants.dlopen.RTLD_GLOBAL
        : undefined;

    for (const candidate of candidates) {
      if (!existsSync(candidate)) continue;
      try {
        const mod: { exports: Record<string, unknown> } = { exports: {} };
        if (dlopenFlags !== undefined) {
          process.dlopen(mod, candidate, dlopenFlags);
        } else {
          process.dlopen(mod, candidate);
        }
        const raw = mod.exports as Partial<SteleLockAddon>;
        if (
          typeof raw.tryLockFile === "function" &&
          typeof raw.unlockFile === "function" &&
          typeof raw.isFileLocked === "function"
        ) {
          cachedSteleAddon = raw as SteleLockAddon;
          return cachedSteleAddon;
        }
      } catch {
        // try next candidate
      }
    }
  } catch {
    // ignore
  }
  cachedSteleAddon = null;
  return null;
}

export function isPidAlive(pid: number): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code;
    if (code === "ESRCH") return false;
    return true; // Fail closed on EPERM or ambiguous errors
  }
}

/**
 * Probes whether an exclusive OS advisory lock (flock) is currently held on lockPath
 * without creating the file. Fails closed (returns true) on unexpected OS/permission errors.
 */
export async function isOsFileLocked(lockPath: string): Promise<boolean> {
  // 1. Native @tty-pt/stele stl_file_lock_is_held (zero subprocesses, O_CLOEXEC)
  const addon = loadSteleLockAddon();
  if (addon) {
    try {
      return Boolean(addon.isFileLocked(lockPath));
    } catch {
      return true; // Fail closed on unexpected OS error (e.g. EACCES)
    }
  }

  // 2. Deno native advisory lock probe
  if (typeof Deno !== "undefined" && typeof Deno.open === "function") {
    try {
      const f = (await Deno.open(lockPath, { read: true, write: true })) as unknown as {
        tryLock?(exclusive?: boolean): Promise<boolean>;
        unlock(): Promise<void>;
        close(): void;
      };
      if (typeof f.tryLock === "function") {
        try {
          const acquired = await f.tryLock(true);
          if (acquired) {
            await f.unlock();
            f.close();
            return false;
          }
          f.close();
          return true;
        } catch {
          try { f.close(); } catch { /* ignore */ }
          return true;
        }
      }
      f.close();
    } catch (err: unknown) {
      if (err instanceof Deno.errors.NotFound) {
        return false;
      }
      return true; // Fail closed on EACCES / ENOTDIR / etc.
    }
  }

  // 3. POSIX flock CLI fallback (only when neither native addon nor Deno tryLock is available)
  try {
    if (!existsSync(lockPath)) return false;
    const res = spawnSync("flock", ["-x", "-n", lockPath, "true"], { timeout: 200 });
    return res.status !== 0;
  } catch {
    return true;
  }
}

function tryAcquireNodeFlockFallback(lockFile: string): Promise<OsFileLockLease | null> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("flock", ["-x", "-n", lockFile, "sh", "-c", "printf READY\\n; exec cat"], {
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      return reject(err);
    }

    let stderr = "";
    child.stderr?.on("data", (d) => {
      stderr += d.toString();
    });

    const cleanup = () => {
      try { child.stdin?.destroy(); } catch { /* ignore */ }
      try { child.kill(); } catch { /* ignore */ }
    };

    child.stdout?.on("data", (chunk) => {
      if (settled) return;
      if (chunk.toString().includes("READY")) {
        settled = true;
        resolve({ filePath: lockFile, release: cleanup });
      }
    });

    child.on("exit", (code) => {
      if (settled) return;
      settled = true;
      // flock -n exits with 1 on EWOULDBLOCK contention; other errors fail closed
      if (code === 1 && stderr.trim() === "") {
        resolve(null);
      } else {
        reject(new Error(stderr.trim() || `flock failed with exit code ${code}`));
      }
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

const activeNativeHandles = new Set<object>();

async function tryAcquireOsLockOnce(lockFile: string): Promise<OsFileLockLease | null> {
  // 1. Native @tty-pt/stele N-API stl_file_lock_try (O_CLOEXEC, fixed-inode, zero subprocesses)
  const addon = loadSteleLockAddon();
  if (addon) {
    const handle = addon.tryLockFile(lockFile);
    if (!handle) return null;
    activeNativeHandles.add(handle);
    let released = false;
    return {
      filePath: lockFile,
      release: () => {
        if (released) return;
        released = true;
        activeNativeHandles.delete(handle);
        addon.unlockFile(handle);
      },
    };
  }

  // 2. Deno native flock(2) on the exact same fixed inode
  if (typeof Deno !== "undefined" && typeof Deno.open === "function") {
    const f = (await Deno.open(lockFile, { create: true, read: true, write: true })) as unknown as {
      tryLock?(exclusive?: boolean): Promise<boolean>;
      unlock(): Promise<void>;
      truncate(len?: number): Promise<void>;
      write(p: Uint8Array): Promise<number>;
      close(): void;
    };
    if (typeof f.tryLock === "function") {
      try {
        const acquired = await f.tryLock(true);
        if (acquired) {
          try {
            const payload = JSON.stringify({ pid: typeof process !== "undefined" ? process.pid : Deno.pid }) + "\n";
            await f.truncate(0);
            await f.write(new TextEncoder().encode(payload));
          } catch {
            // Diagnostic write is best-effort; kernel flock owns exclusion
          }
          let released = false;
          return {
            filePath: lockFile,
            release: async () => {
              if (released) return;
              released = true;
              try { await f.unlock(); } catch { /* ignore */ }
              try { f.close(); } catch { /* ignore */ }
            },
          };
        }
        f.close();
        return null;
      } catch (err) {
        try { f.close(); } catch { /* ignore */ }
        throw err;
      }
    }
    f.close();
  }

  // 3. Node POSIX flock CLI fallback (exact same kernel flock inode)
  return await tryAcquireNodeFlockFallback(lockFile);
}

/**
 * Acquires a kernel-enforced fixed-inode advisory lock on lockFile with bounded timeout.
 * Never unlinks lockFile; process crash/SIGKILL releases the lock instantaneously in the kernel.
 */
export async function acquireOsFileLock(
  lockFile: string,
  timeoutMs: number = 3000,
): Promise<OsFileLockLease> {
  const start = Date.now();
  while (true) {
    const lease = await tryAcquireOsLockOnce(lockFile);
    if (lease) return lease;
    if (Date.now() - start >= timeoutMs) {
      throw new Error(`Failed to acquire memory lock on ${lockFile} after ${timeoutMs}ms (lock contention)`);
    }
    const backoff = 15 + Math.floor(Math.random() * 15);
    await new Promise((resolve) => setTimeout(resolve, backoff));
  }
}

export function isLockHeldInCurrentContext(dir: string): boolean {
  const normalized = resolvePath(dir);
  const currentHeld = heldLockDirs.getStore();
  return Boolean(currentHeld && currentHeld.has(normalized));
}

export async function withLock<T>(
  dir: string,
  fn: () => Promise<T>,
  opts: LockOptions = {},
): Promise<T> {
  const normalizedDir = resolvePath(dir);
  const currentHeld = heldLockDirs.getStore();
  if (currentHeld && currentHeld.has(normalizedDir)) {
    return await fn();
  }

  const timeoutMs = opts.timeoutMs ?? 3000;
  const start = Date.now();

  // 1. In-process FIFO queue: serializes coroutines within the same OS process
  let releaseInProcess: () => void = () => {};
  const currentLock = inProcessLocks.get(normalizedDir) ?? Promise.resolve();
  const lockAcquiredPromise = new Promise<void>((resolve) => {
    releaseInProcess = resolve;
  });
  const chained = currentLock.then(() => lockAcquiredPromise, () => lockAcquiredPromise);
  inProcessLocks.set(normalizedDir, chained);

  const lockFile = join(dir, ".mm.lock");
  let waitTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      currentLock,
      new Promise<never>((_, reject) => {
        waitTimer = setTimeout(() => {
          reject(new Error(`Failed to acquire memory lock on ${lockFile} after ${timeoutMs}ms (lock contention)`));
        }, timeoutMs);
      }),
    ]);
  } catch (err) {
    releaseInProcess();
    if (inProcessLocks.get(normalizedDir) === chained) {
      inProcessLocks.delete(normalizedDir);
    }
    throw err;
  } finally {
    if (waitTimer !== undefined) clearTimeout(waitTimer);
  }

  // 2. Cross-process kernel advisory flock on fixed-inode .mm.lock
  let lease: OsFileLockLease | null = null;
  const nextHeld = new Set(currentHeld);
  nextHeld.add(normalizedDir);

  try {
    await mkdir(dir, { recursive: true });
    const remainingMs = Math.max(20, timeoutMs - (Date.now() - start));
    lease = await acquireOsFileLock(lockFile, remainingMs);
    return await heldLockDirs.run(nextHeld, fn);
  } finally {
    if (lease) {
      await lease.release();
    }
    releaseInProcess();
    if (inProcessLocks.get(normalizedDir) === chained) {
      inProcessLocks.delete(normalizedDir);
    }
  }
}

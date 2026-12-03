import assert from "node:assert";
import { makeStoreTool } from "../src/tools/store.ts";
import { makeConsolidateTool } from "../src/tools/consolidate.ts";
import { flushSessionBuffer, activeSessionBuffer } from "../src/hooks/events.ts";
import { withLock } from "../src/lock.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { give } from "../src/tools/index.ts";
import type { CormRunner } from "../src/corm.ts";
import type { PiExecResult } from "../src/hooks/events.ts";
import { join } from "node:path";
import { writeFile, readFile } from "node:fs/promises";
import { existsSync, readdirSync } from "node:fs";

const homeDir = Deno.env.get("HOME") || "";
const releasesRoot = join(homeDir, ".pi/agent/install/releases");
const dynamicReleases = existsSync(releasesRoot)
  ? readdirSync(releasesRoot).sort().reverse()
  : [];
const releases = [...dynamicReleases, "1.5.2", "1.4.0", "1.3.0", "1.2.0"];
const activeRelease = releases.find((r) => existsSync(join(releasesRoot, `${r}/node_modules/jiti`)));
const candidateNodeModules = [
  ...(activeRelease ? [join(releasesRoot, `${activeRelease}/node_modules`)] : []),
  join(homeDir, ".pi/agent/npm/node_modules"),
  join(homeDir, ".bun/install/global/node_modules"),
  join(releasesRoot, "1.5.2/node_modules"),
];
const nodeModulesPath = candidateNodeModules.find((p) => existsSync(join(p, "jiti"))) || candidateNodeModules[0];

class ThreadSafeFakeStore {
  public records = new Map<number, string>();
  public nextId = 1;
  public delayMs = 10;

  createRunner(): CormRunner {
    return {
      run: async (inv): Promise<PiExecResult> => {
        const { args } = inv;
        // Simulate a small asynchronous I/O delay
        await new Promise((r) => setTimeout(r, this.delayMs));

        if (args[0] === "-g") {
          // List refs
          const lines = Array.from(this.records.keys()).map((k) => String(k)).join("\n");
          return { code: 0, stdout: lines, stderr: "" };
        }
        if (args[0] === "-p") {
          // Store ref:payload
          const refArg = args[1];
          const colonIdx = refArg.indexOf(":");
          const ref = Number(refArg.slice(0, colonIdx));
          const payload = refArg.slice(colonIdx + 1);

          if (this.records.has(ref)) {
            // Ref collision detection!
            return { code: 1, stdout: "", stderr: `Collision: ref ${ref} already exists!` };
          }
          this.records.set(ref, payload);
          return { code: 0, stdout: String(ref), stderr: "" };
        }
        if (args[0] === "-r" && args[1] === "-g") {
          // Get ref
          const ref = Number(args[2]);
          const payload = this.records.get(ref);
          if (payload) return { code: 0, stdout: payload, stderr: "" };
          return { code: 1, stdout: "", stderr: "not found" };
        }
        if (args[0] === "-q" || args[0] === "-k") {
          const ref = Number(args[1]);
          const payload = this.records.get(ref);
          if (payload) return { code: 0, stdout: payload, stderr: "" };
          return { code: 1, stdout: "", stderr: "not found" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    };
  }
}

Deno.test("concurrency: simultaneous manual stores receive unique refs without collision", async () => {
  const store = new ThreadSafeFakeStore();
  const tmpDir = await Deno.makeTempDir({ prefix: "mm-concurrency-test-" });
  const ctx = { cwd: tmpDir, hasUI: false, mode: "agent" };

  const envFn = give({
    cwd: tmpDir,
    runner: store.createRunner(),
    nowProvider: () => new Date("2026-10-15T10:00:00Z"),
    cfg: { ...DEFAULT_CONFIG, cormBin: "/usr/bin/corm", memDir: tmpDir },
  });

  const tool = makeStoreTool(envFn);

  // Launch 8 concurrent store operations
  const tasks = Array.from({ length: 8 }, (_, i) =>
    tool.execute(`call_${i}`, { summary: `Concurrent memory item ${i}` }, undefined, undefined, ctx)
  );

  const results = await Promise.all(tasks);

  // Collect all allocated refs
  const refs = results.map((r: { details?: unknown }) => (r.details as { ref: number }).ref);
  assert.strictEqual(refs.length, 8);

  // Ensure all 8 refs are strictly unique (no collision)
  const uniqueRefs = new Set(refs);
  assert.strictEqual(uniqueRefs.size, 8);
  assert.strictEqual(store.records.size, 8);
});

Deno.test("concurrency: simultaneous automatic episode flush vs manual store allocate distinct refs", async () => {
  const store = new ThreadSafeFakeStore();
  const tmpDir = await Deno.makeTempDir({ prefix: "mm-concurrency-flush-" });
  const ctx = { cwd: tmpDir, hasUI: false, mode: "agent" };

  const envFn = give({
    cwd: tmpDir,
    runner: store.createRunner(),
    nowProvider: () => new Date("2026-10-15T10:00:00Z"),
    cfg: { ...DEFAULT_CONFIG, cormBin: "/usr/bin/corm", memDir: tmpDir },
  });

  // Seed activeSessionBuffer with an event
  activeSessionBuffer.clear();
  activeSessionBuffer.record({
    id: "evt_concurrency_1",
    timestamp: "2026-10-15T10:00:00Z",
    toolName: "bash",
    summary: "cargo test: all 12 tests passed",
    isError: false,
    approach: "cargo test",
    outcome: "worked",
  });

  const storeTool = makeStoreTool(envFn);

  // Run auto-flush and manual store concurrently
  const [flushRef, storeRes] = await Promise.all([
    flushSessionBuffer(envFn, ctx),
    storeTool.execute("call_manual", { summary: "Manual store concurrent with flush" }, undefined, undefined, ctx),
  ]);

  const manualRef = (storeRes.details as { ref: number }).ref;
  assert.notStrictEqual(flushRef, null);
  assert.notStrictEqual(flushRef, manualRef);

  // Verify both exist in store
  assert.strictEqual(store.records.has(flushRef!), true);
  assert.strictEqual(store.records.has(manualRef), true);
  assert.strictEqual(store.records.size, 2);
});

Deno.test("concurrency: simultaneous consolidation attempts allocate unique refs without collision", async () => {
  const store = new ThreadSafeFakeStore();
  const tmpDir = await Deno.makeTempDir({ prefix: "mm-concurrency-consolidate-" });
  const ctx = { cwd: tmpDir, hasUI: false, mode: "agent" };

  const envFn = give({
    cwd: tmpDir,
    runner: store.createRunner(),
    nowProvider: () => new Date("2026-10-15T10:00:00Z"),
    cfg: { ...DEFAULT_CONFIG, cormBin: "/usr/bin/corm", memDir: tmpDir },
  });

  // Seed store with an L0 source episode at ref 1
  store.records.set(
    1,
    `2026-10-15:{"level":"L0","type":"episode","summary":"Source episode","lifecycle":"observed"}`
  );

  const consolidateTool = makeConsolidateTool(envFn);

  // Run two consolidation calls concurrently targeting different abstractions
  const [res1, res2] = await Promise.all([
    consolidateTool.execute("call_c1", {
      targetLevel: "L1",
      sourceRefs: [1],
      summary: "First concurrent investigation",
    }, undefined, undefined, ctx),
    consolidateTool.execute("call_c2", {
      targetLevel: "L1",
      sourceRefs: [1],
      summary: "Second distinct concurrent investigation",
    }, undefined, undefined, ctx),
  ]);

  const ref1 = (res1.details as { ref: number }).ref;
  const ref2 = (res2.details as { ref: number }).ref;

  assert.notStrictEqual(ref1, ref2);
  assert.strictEqual(store.records.has(ref1), true);
  assert.strictEqual(store.records.has(ref2), true);
  assert.strictEqual(store.records.size, 3);
});

Deno.test("concurrency: withLock aborts safely on prolonged OS lock contention instead of bypassing", async () => {
  const { acquireOsFileLock } = await import("../src/lock.ts");
  const tmpDir = await Deno.makeTempDir({ prefix: "mm-lock-timeout-" });
  const lockFile = join(tmpDir, ".mm.lock");

  const held = await acquireOsFileLock(lockFile, 500);

  let executionAttempted = false;
  let caughtError: Error | null = null;

  try {
    await withLock(
      tmpDir,
      () => {
        executionAttempted = true;
        return Promise.resolve();
      },
      { timeoutMs: 120 },
    );
  } catch (err) {
    caughtError = err as Error;
  } finally {
    await held.release();
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }

  assert.strictEqual(executionAttempted, false);
  assert.notStrictEqual(caughtError, null);
  assert.strictEqual(caughtError!.message.includes("lock contention"), true);
});

Deno.test("concurrency: 0-byte empty and malformed .mm.lock files never wedge kernel flock acquisition", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "mm-lock-legacy-" });
  const lockFile = join(tmpDir, ".mm.lock");

  try {
    // 0-byte empty file (previously permanently bricked pi-mm)
    await writeFile(lockFile, "");
    let ranEmpty = false;
    await withLock(tmpDir, async () => { ranEmpty = true; }, { timeoutMs: 500 });
    assert.strictEqual(ranEmpty, true);

    // Malformed garbage contents
    await writeFile(lockFile, "not valid json {{{");
    let ranMalformed = false;
    await withLock(tmpDir, async () => { ranMalformed = true; }, { timeoutMs: 500 });
    assert.strictEqual(ranMalformed, true);

    // Zero leftover temp or recovery lock files
    const entries = readdirSync(tmpDir);
    assert.strictEqual(entries.some((e) => e.includes(".tmp.") || e.includes(".recovery.lock")), false);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("concurrency: .mm.lock maintains a fixed inode across consecutive owners without unlinking", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "mm-lock-inode-" });
  const lockFile = join(tmpDir, ".mm.lock");

  try {
    let ino1 = 0;
    await withLock(tmpDir, async () => {
      ino1 = (await Deno.stat(lockFile)).ino!;
    });
    assert.ok(ino1 > 0);

    // File still exists on same inode after release
    assert.strictEqual((await Deno.stat(lockFile)).ino, ino1);

    let ino2 = 0;
    await withLock(tmpDir, async () => {
      ino2 = (await Deno.stat(lockFile)).ino!;
    });
    assert.strictEqual(ino2, ino1);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("concurrency: withLock supports re-entrancy within the same async context", async () => {
  const { isLockHeldInCurrentContext } = await import("../src/lock.ts");
  const tmpDir = await Deno.makeTempDir({ prefix: "mm-lock-reentrant-" });

  try {
    assert.strictEqual(isLockHeldInCurrentContext(tmpDir), false);
    const val = await withLock(tmpDir, async () => {
      assert.strictEqual(isLockHeldInCurrentContext(tmpDir), true);
      return await withLock(tmpDir, async () => {
        assert.strictEqual(isLockHeldInCurrentContext(tmpDir), true);
        return 42;
      }, { timeoutMs: 200 });
    }, { timeoutMs: 500 });
    assert.strictEqual(val, 42);
    assert.strictEqual(isLockHeldInCurrentContext(tmpDir), false);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("concurrency: withLock is strictly fail-closed on filesystem setup error and releases in-process queue", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "mm-lock-failclosed-" });
  const blockerFile = join(tmpDir, "not-a-dir");
  await writeFile(blockerFile, "file");

  try {
    let executed = false;
    let err1: Error | null = null;
    try {
      await withLock(blockerFile, async () => { executed = true; }, { timeoutMs: 200 });
    } catch (e) {
      err1 = e as Error;
    }
    assert.strictEqual(executed, false);
    assert.notStrictEqual(err1, null);

    // Replace blocker file with a real directory; in-process mutex must NOT be wedged
    await Deno.remove(blockerFile);
    await Deno.mkdir(blockerFile);
    let recovered = false;
    await withLock(blockerFile, async () => { recovered = true; }, { timeoutMs: 300 });
    assert.strictEqual(recovered, true);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("concurrency: isPidAlive rejects cleanly on ambiguous error (only ESRCH is dead)", async () => {
  const { isPidAlive } = await import("../src/lock.ts");
  assert.strictEqual(isPidAlive(Deno.pid), true);
  assert.strictEqual(isPidAlive(99999999), false);
  assert.strictEqual(isPidAlive(0), false);
  assert.strictEqual(isPidAlive(-1), false);
});

Deno.test("concurrency: multiple separate Deno OS processes synchronize safely via withLock", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "mm-proc-lock-" });
  const counterFile = join(tmpDir, "counter.txt");
  await writeFile(counterFile, "0");

  const lockUrl = new URL("../src/lock.ts", import.meta.url).href;
  const workerScript = `
    import { withLock } from ${JSON.stringify(lockUrl)};
    import { readFile, writeFile } from "node:fs/promises";
    const dir = Deno.args[0];
    const counter = Deno.args[1];
    for (let i = 0; i < 4; i++) {
      await withLock(dir, async () => {
        const val = parseInt((await readFile(counter, "utf8")).trim(), 10);
        await new Promise((r) => setTimeout(r, 15));
        await writeFile(counter, String(val + 1));
      }, { timeoutMs: 5000 });
    }
  `;

  try {
    const procs = Array.from({ length: 4 }, () =>
      new Deno.Command(Deno.execPath(), {
        args: ["eval", "--sloppy-imports", "--node-modules-dir=none", workerScript, tmpDir, counterFile],
        stdout: "piped",
        stderr: "piped",
      }).output()
    );
    const results = await Promise.all(procs);
    for (const r of results) {
      assert.strictEqual(r.code, 0, new TextDecoder().decode(r.stderr));
    }
    const finalCount = parseInt((await readFile(counterFile, "utf8")).trim(), 10);
    assert.strictEqual(finalCount, 16);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("concurrency: Node production runtime multi-process contention serializes on identical fixed inode and recovers instantaneously from SIGKILL", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "mm-node-flock-" });
  const lockFile = join(tmpDir, ".mm.lock");
  const logFile = join(tmpDir, "events.log");
  await writeFile(logFile, "");

  const lockTsPath = new URL("../src/lock.ts", import.meta.url).pathname;
  const jitiPath = join(nodeModulesPath, "jiti");
  const hasJiti = existsSync(jitiPath);

  try {
    const runnerCode = hasJiti
      ? `
        const { createJiti } = require(${JSON.stringify(jitiPath)});
        const jiti = createJiti(${JSON.stringify(lockTsPath)});
        const { withLock } = jiti(${JSON.stringify(lockTsPath)});
        const fs = require("node:fs");
        const dir = process.argv[1];
        const log = process.argv[2];
        const id = process.argv[3];
        (async () => {
          for (let i = 0; i < 3; i++) {
            await withLock(dir, async () => {
              const ino = fs.statSync(dir + "/.mm.lock").ino;
              fs.appendFileSync(log, "ENTER:" + id + ":" + ino + "\\n");
              await new Promise((r) => setTimeout(r, 20));
              fs.appendFileSync(log, "EXIT:" + id + ":" + ino + "\\n");
            }, { timeoutMs: 5000 });
          }
        })().catch((e) => { console.error(e); process.exit(1); });
      `
      : `
        import { withLock } from ${JSON.stringify(new URL("../src/lock.ts", import.meta.url).href)};
        import fs from "node:fs";
        const dir = process.argv[1];
        const log = process.argv[2];
        const id = process.argv[3];
        for (let i = 0; i < 3; i++) {
          await withLock(dir, async () => {
            const ino = fs.statSync(dir + "/.mm.lock").ino;
            fs.appendFileSync(log, "ENTER:" + id + ":" + ino + "\\n");
            await new Promise((r) => setTimeout(r, 20));
            fs.appendFileSync(log, "EXIT:" + id + ":" + ino + "\\n");
          }, { timeoutMs: 5000 });
        }
      `;

    const nodeArgsBase = hasJiti ? ["-e", runnerCode] : ["--input-type=module", "-e", runnerCode];
    const procs = Array.from({ length: 4 }, (_, idx) =>
      new Deno.Command("node", {
        args: [...nodeArgsBase, tmpDir, logFile, String(idx)],
        stdout: "piped",
        stderr: "piped",
      }).output()
    );
    const outs = await Promise.all(procs);
    for (const o of outs) {
      assert.strictEqual(o.code, 0, new TextDecoder().decode(o.stderr));
    }

    const lines = (await readFile(logFile, "utf8")).trim().split("\n").filter(Boolean);
    assert.strictEqual(lines.length, 24);
    let active = 0;
    const inodes = new Set<string>();
    for (const line of lines) {
      const [kind, , ino] = line.split(":");
      inodes.add(ino);
      if (kind === "ENTER") {
        active++;
        assert.strictEqual(active, 1, `Concurrent critical section overlap: ${lines.join(", ")}`);
      } else {
        active--;
        assert.strictEqual(active, 0);
      }
    }
    assert.strictEqual(inodes.size, 1, "All Node processes must lock the identical fixed inode");

    // 2. Instant SIGKILL recovery (< 300ms — no 5s stale wait)
    const holderCode = hasJiti
      ? `
        const { createJiti } = require(${JSON.stringify(jitiPath)});
        const jiti = createJiti(${JSON.stringify(lockTsPath)});
        const { withLock } = jiti(${JSON.stringify(lockTsPath)});
        withLock(process.argv[1], async () => {
          process.stdout.write("HELD\\n");
          setInterval(() => {}, 10000);
          await new Promise(() => {});
        }, { timeoutMs: 5000 });
      `
      : `
        import { withLock } from ${JSON.stringify(new URL("../src/lock.ts", import.meta.url).href)};
        await withLock(process.argv[1], async () => {
          process.stdout.write("HELD\\n");
          setInterval(() => {}, 10000);
          await new Promise(() => {});
        }, { timeoutMs: 5000 });
      `;
    const holder = new Deno.Command("node", {
      args: [...(hasJiti ? ["-e", holderCode] : ["--input-type=module", "-e", holderCode]), tmpDir],
      stdout: "piped",
      stderr: "piped",
    }).spawn();

    const reader = holder.stdout.getReader();
    const decoder = new TextDecoder();
    let seen = "";
    while (!seen.includes("HELD")) {
      const { value, done } = await reader.read();
      if (done) break;
      seen += decoder.decode(value);
    }
    reader.releaseLock();
    assert.strictEqual(seen.includes("HELD"), true);

    // While Node holds .mm.lock, Deno withLock sees contention
    let contended = false;
    try {
      await withLock(tmpDir, async () => {}, { timeoutMs: 80 });
    } catch (e) {
      contended = String(e).includes("lock contention");
    }
    assert.strictEqual(contended, true, "Deno must respect kernel flock held by Node");

    // SIGKILL Node holder -> kernel releases immediately
    holder.kill("SIGKILL");
    await holder.status;

    const t0 = Date.now();
    let acquiredAfterKill = false;
    await withLock(tmpDir, async () => { acquiredAfterKill = true; }, { timeoutMs: 1000 });
    const elapsed = Date.now() - t0;
    assert.strictEqual(acquiredAfterKill, true);
    assert.ok(elapsed < 300, `Expected instant kernel SIGKILL recovery (<300ms), got ${elapsed}ms`);

    // Zero .tmp or .recovery.lock artifacts
    const files = readdirSync(tmpDir);
    assert.strictEqual(files.some((f) => f.includes(".tmp.") || f.includes(".recovery.lock")), false);
    assert.strictEqual(existsSync(lockFile), true);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("concurrency: O_CLOEXEC prevents child process spawned during withLock from pinning .mm.lock", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "mm-lock-cloexec-" });
  let sleeper: Deno.ChildProcess | null = null;
  try {
    await withLock(tmpDir, async () => {
      sleeper = new Deno.Command("sleep", {
        args: ["5"],
        stdout: "null",
        stderr: "null",
      }).spawn();
      await new Promise((r) => setTimeout(r, 30));
    }, { timeoutMs: 500 });

    // Even while sleeper is still alive, .mm.lock MUST be free now
    let reacquired = false;
    await withLock(tmpDir, async () => { reacquired = true; }, { timeoutMs: 250 });
    assert.strictEqual(reacquired, true);
  } finally {
    if (sleeper) {
      try { (sleeper as Deno.ChildProcess).kill("SIGKILL"); } catch { /* ignore */ }
      try { await (sleeper as Deno.ChildProcess).status; } catch { /* ignore */ }
    }
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
});

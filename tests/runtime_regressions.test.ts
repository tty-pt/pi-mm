import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CodeStore } from "../src/code/store.ts";
import { bindMemoryToCode, verifyLoreBindingsForSymbols } from "../src/code/lore_binding.ts";
import { clearSessionVisitedModules, deriveModuleKey, synthesizeFirstTouchModuleDossier } from "../src/code/dossier.ts";
import { clearSessionHints, drainSessionHints, enqueueSessionHint } from "../src/hooks/hint_queue.ts";
import { registerHooks } from "../src/hooks/events.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { isCormNotFound, type CormRunner, type Invocation } from "../src/corm.ts";
import { decodePayload, encodeHtokPayload, isCleanSummaryText } from "../src/payload.ts";
import { executeHybridScan } from "../src/tools/scan.ts";
import { fetchEnvelope } from "../src/tools/traverse.ts";
import { makeRecallTool } from "../src/tools/recall.ts";
import type { ToolEnv } from "../src/tools/index.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeMockEnv(memDir: string, runner: CormRunner): ToolEnv {
  return {
    cfg: {
      ...DEFAULT_CONFIG,
      memDir,
      cormBin: "corm",
      embedUrl: undefined,
      embedModel: undefined,
    },
    runner,
    nowProvider: () => new Date("2026-11-29T00:00:00Z"),
    cwd: memDir,
  };
}

Deno.test("Fix 1: verifyLoreBindingsForSymbols fails closed on empty targetSymbols", async () => {
  const root = makeTempDir("pi-mm-drift-empty-");
  try {
    mkdirSync(join(root, "mods", "nd", "ux"), { recursive: true });
    const fileA = join(root, "mods", "nd", "ux", "nd_seven_gl.c");
    writeFileSync(fileA, "void render_frame(int w, int h) { return; }\n", "utf8");

    const store = new CodeStore({ projectRoot: root, indexDir: join(root, ".pi", "code"), persistToCorm: false });
    await store.ensureIndexed();

    bindMemoryToCode(store, 1176, {
      level: "L1",
      type: "invariant",
      lifecycle: "tested",
      summary: "render_frame in mods/nd/ux/nd_seven_gl.c must not stall GPU",
    });

    // Mutate symbol to make binding stale_suspect
    writeFileSync(fileA, "void render_frame_v2(int w, int h, int d) { return; }\n", "utf8");
    await store.refreshFile("mods/nd/ux/nd_seven_gl.c");

    // Empty target list MUST return [] (never dump global stale bindings)
    const emptyRes = verifyLoreBindingsForSymbols(store, []);
    assert.equal(emptyRes.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

Deno.test("Fix 1 & 4: bounded hint queue drains into before_agent_start without deliverAs nextTurn clobbering", async () => {
  clearSessionHints();
  const root = makeTempDir("pi-mm-hints-");
  try {
    assert.equal(enqueueSessionHint("sess-h1", "hint A"), true);
    assert.equal(enqueueSessionHint("sess-h1", "hint A"), false); // dedup exact
    assert.equal(enqueueSessionHint("sess-h1", "hint B"), true);
    const drained = drainSessionHints("sess-h1");
    assert.equal(drained, "hint A\n\nhint B");
    assert.equal(drainSessionHints("sess-h1"), "");

    // Character budget bounding
    enqueueSessionHint("sess-h2", "x".repeat(5000), 4, 200);
    const clipped = drainSessionHints("sess-h2");
    assert.ok(clipped.length <= 200 && clipped.endsWith("..."));

    // Hook integration: editing out-of-workspace file triggers 0 sendMessage calls and 0 queued hints
    const handlers = new Map<string, (ev: unknown, ctx?: unknown) => Promise<unknown>>();
    const sentMessages: unknown[] = [];
    const fakePi = {
      on: (event: string, fn: (ev: unknown, ctx?: unknown) => Promise<unknown>) => { handlers.set(event, fn); },
      sendMessage: (msg: unknown, opts?: unknown) => { sentMessages.push({ msg, opts }); },
      registerTool: () => {},
      exec: () => Promise.resolve({ code: 0, stdout: "", stderr: "" }),
    };

    const runner: CormRunner = {
      run(_inv: Invocation) {
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    };
    const env = makeMockEnv(join(root, ".mm"), runner);
    mkdirSync(env.cfg.memDir, { recursive: true });
    registerHooks(fakePi as unknown as import("../src/hooks/events.ts").Pi, () => Promise.resolve(env));

    const ctx = { cwd: root, hasUI: false, mode: "agent", sessionId: "sess-hook-1" };
    await handlers.get("session_start")?.({}, ctx);
    const onToolResult = handlers.get("tool_result");
    assert.ok(onToolResult);

    await onToolResult({
      toolName: "edit",
      input: { path: "/tmp/outside-other-repo/Makefile" },
      content: [{ type: "text", text: "ok" }],
    }, ctx);

    assert.equal(sentMessages.length, 0);
    assert.equal(drainSessionHints("sess-hook-1"), "");

    // Enqueued hint drains into before_agent_start systemPromptOptions.sections["mm_hints"]
    enqueueSessionHint("sess-hook-1", "=== Bounded Dossier ===");
    const onBeforeStart = handlers.get("before_agent_start");
    assert.ok(onBeforeStart);
    const startEv: Record<string, unknown> = {
      prompt: "Commit your work.",
      messageType: "user",
      systemPromptOptions: { sections: {} as Record<string, string> },
    };
    await onBeforeStart(startEv, ctx);
    const sections = (startEv["systemPromptOptions"] as { sections: Record<string, string> }).sections;
    assert.equal(sections["mm_hints"], "=== Bounded Dossier ===");
    assert.equal(sentMessages.length, 0);
  } finally {
    clearSessionHints();
    rmSync(root, { recursive: true, force: true });
  }
});

Deno.test("Fix 2: UTF-8 mangled HTOK fails closed and scan hydrates raw stdoutBytes past rank 15", async () => {
  const rawTelemetry = encodeHtokPayload("2026-11-28", {
    level: "L0",
    type: "episode",
    lifecycle: "observed",
    summary: "write /tmp/whisper_hdr_prefix.h",
    context: { project: "site" },
  });

  // Raw bytes decode losslessly
  const clean = decodePayload(rawTelemetry);
  assert.equal(clean.envelope.summary, "write /tmp/whisper_hdr_prefix.h");

  // Lossy UTF-8 string decoding introduces U+FFFD and MUST fail closed (never word-salad)
  const mangledStr = new TextDecoder("utf-8").decode(rawTelemetry);
  assert.ok(mangledStr.includes("\ufffd"), "HTOK v4 bytes should produce U+FFFD under UTF-8 decode");
  const bad = decodePayload(mangledStr);
  assert.ok(bad.envelope.summary.startsWith("[Corrupted payload"));
  assert.equal(isCleanSummaryText(bad.envelope.summary), false);

  // Hybrid scan with 16 L0 telemetry records ahead of 2 L2 decisions (ranks 17-18)
  const memDir = makeTempDir("pi-mm-scan-htok-");
  try {
    const db = new Map<number, Uint8Array>();
    const scanLines: string[] = [];
    for (let i = 1; i <= 16; i++) {
      db.set(i, rawTelemetry);
      scanLines.push(`${i} ${(1.0 - i * 0.01).toFixed(4)} ${mangledStr}`);
    }
    const goodL2Bytes = encodeHtokPayload("2026-11-28", {
      level: "L2",
      type: "decision",
      lifecycle: "supported",
      summary: "Route all whisper STT through libstigma.so instead of vendoring whisper.cpp",
      context: { project: "site" },
    });
    const goodL2Mangled = new TextDecoder("utf-8").decode(goodL2Bytes);
    db.set(17, goodL2Bytes);
    scanLines.push(`17 0.5000 ${goodL2Mangled}`);

    const runner: CormRunner = {
      run(inv: Invocation) {
        if (inv.args.includes("-X")) {
          return Promise.resolve({ code: 0, stdout: scanLines.join("\n"), stderr: "" });
        }
        if (inv.args[0] === "-r" && inv.args[1] === "-g") {
          const ref = Number(inv.args[2]);
          const bytes = db.get(ref);
          if (!bytes) return Promise.resolve({ code: 0, stdout: "-1\n", stderr: "" });
          return Promise.resolve({
            code: 0,
            stdout: new TextDecoder("utf-8").decode(bytes),
            stdoutBytes: bytes,
            stderr: "",
          });
        }
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    };

    const env = makeMockEnv(memDir, runner);
    const { records } = await executeHybridScan(env, {
      topic: "whisper libstigma",
      limit: 5,
      overfetch: true,
      includeL0: false,
      excludeRawTelemetry: true,
    });

    assert.equal(records.length, 1);
    assert.equal(records[0].ref, 17);
    assert.equal(
      records[0].envelope?.summary,
      "Route all whisper STT through libstigma.so instead of vendoring whisper.cpp",
    );
  } finally {
    rmSync(memDir, { recursive: true, force: true });
  }
});

Deno.test("Fix 3: isCormNotFound handles -1 sentinel and zoomRef falls back to standing_directives.json", async () => {
  assert.equal(isCormNotFound({ code: 0, stdout: "-1\n" }), true);
  assert.equal(isCormNotFound({ code: 0, stdout: "-1" }), true);
  assert.equal(isCormNotFound({ code: 0, stdout: "" }), true);
  assert.equal(isCormNotFound({ code: 0, stdoutBytes: new TextEncoder().encode("-1\n") }), true);
  assert.equal(isCormNotFound({ code: 1, stdout: "ok" }), true);
  assert.equal(isCormNotFound({ code: 0, stdout: "2026-11-28 hello" }), false);

  const memDir = makeTempDir("pi-mm-zoom-sentinel-");
  try {
    writeFileSync(
      join(memDir, "standing_directives.json"),
      JSON.stringify([
        {
          ref: 13054,
          summary: "Strict library/app separation and zero useless renames across libbud, libstele, and demo-app",
          subsystem: "bud-stele-demo",
          project: "site",
        },
      ]),
      "utf8",
    );

    const runner: CormRunner = {
      run(inv: Invocation) {
        if (inv.args[0] === "-r" && inv.args[1] === "-g") {
          return Promise.resolve({ code: 0, stdout: "-1\n", stdoutBytes: new TextEncoder().encode("-1\n"), stderr: "" });
        }
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    };

    const env = makeMockEnv(memDir, runner);

    // fetchEnvelope MUST return null on "-1\n"
    const envItem = await fetchEnvelope(env, `${memDir}/mem.db@joint,lemma:a:b`, "", memDir, {}, 13054);
    assert.equal(envItem, null);

    const recallTool = makeRecallTool(() => Promise.resolve(env));
    const ctx = { cwd: memDir, hasUI: false, mode: "agent" };

    // Standing directive ref zooms cleanly instead of returning "Summary: -1"
    const resDirective = await recallTool.execute("t1", { zoomRef: 13054 }, undefined, undefined, ctx);
    const txtDirective = resDirective.content[0]?.text ?? "";
    assert.ok(txtDirective.includes("Strict library/app separation"));
    assert.ok(!txtDirective.includes("Summary: -1"));

    // Truly nonexistent ref returns not-found
    const resMissing = await recallTool.execute("t2", { zoomRef: 99999999 }, undefined, undefined, ctx);
    const txtMissing = resMissing.content[0]?.text ?? "";
    assert.ok(txtMissing.includes("not found in database"));
  } finally {
    rmSync(memDir, { recursive: true, force: true });
  }
});

Deno.test("Fix 4: deriveModuleKey enforces workspace containment and rejects bare filenames", async () => {
  assert.equal(deriveModuleKey("/home/quirinpa/other-app/Makefile", "/home/quirinpa/site"), "");
  assert.equal(deriveModuleKey("/home/quirinpa/other-app/core/proto_p2p.c"), "");
  assert.equal(deriveModuleKey("lore_binding.ts", "/home/quirinpa/site"), "");
  assert.equal(deriveModuleKey("Makefile", "/home/quirinpa/site"), "");
  assert.equal(deriveModuleKey("/home/quirinpa/site/mods/song/song.c", "/home/quirinpa/site"), "mods/song");
  assert.equal(deriveModuleKey("external/libbud/src/bud.c", "/home/quirinpa/site"), "external/libbud");
  assert.equal(deriveModuleKey(".pi/extensions/pi-mm/src/code/dossier.ts", "/home/quirinpa/site"), ".pi/extensions/pi-mm");

  const root = makeTempDir("pi-mm-dossier-contain-");
  try {
    clearSessionVisitedModules();
    mkdirSync(join(root, "mods", "nd", "ux"), { recursive: true });
    writeFileSync(join(root, "mods", "nd", "ux", "nd_seven_gl.c"), "void render_nd(void) {}\n", "utf8");
    const store = new CodeStore({ projectRoot: root, indexDir: join(root, ".pi", "code"), persistToCorm: false });
    await store.ensureIndexed();
    bindMemoryToCode(store, 754, {
      level: "L1",
      type: "invariant",
      lifecycle: "tested",
      summary: "render_nd invariant in mods/nd/ux/nd_seven_gl.c",
    });

    assert.equal(synthesizeFirstTouchModuleDossier(store, "sess-c1", "/home/quirinpa/other-app/Makefile"), "");
    assert.equal(synthesizeFirstTouchModuleDossier(store, "sess-c1", "lore_binding.ts"), "");
  } finally {
    clearSessionVisitedModules();
    rmSync(root, { recursive: true, force: true });
  }
});

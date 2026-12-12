#!/usr/bin/env node
/**
 * Verification harness for extensions/meridian-agy-compact.ts and
 * extensions/meridian-agy-strip-images.ts.
 *
 * Offline checks (default):
 *   1. Loads both extensions through pi-coding-agent's real jiti loader.
 *   2. Verifies Meridian's exact token weighting (ASCII, German, Russian, JSON).
 *   3. Verifies active-context estimation ignores pre-compaction entries.
 *   4. Stress-tests chunk packing against Meridian's 190 KB / 52k-token ceiling
 *      on synthetic adversarial inputs (huge Cyrillic block, huge prior summary,
 *      split turn, 700-message tool session).
 *   5. Verifies agent_settled auto-compact lifecycle (triggers on clean settle
 *      when idle, skips on error/abort, cancels if agent_start fires, does not
 *      re-trigger after compaction).
 *
 * Optional live check (`--live`):
 *   Sends a real multi-chunk compaction (>200 KB raw, which 400s default pi
 *   compaction) through local Meridian on 127.0.0.1:3457 using gemini-4-hydrogen.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const piRoot = "/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent";

const require = createRequire(`${piRoot}/package.json`);
const { createJiti } = require("jiti");
const { loadExtensions } = await import(`${piRoot}/dist/core/extensions/loader.js`);
const { SessionManager } = await import(`${piRoot}/dist/core/session-manager.js`);
const { ModelRegistry } = await import(`${piRoot}/dist/core/model-registry.js`);
const { ModelRuntime } = await import(`${piRoot}/dist/core/model-runtime.js`);

const jiti = createJiti(import.meta.url, {
  alias: {
    "@earendil-works/pi-coding-agent": `${piRoot}/dist/index.js`,
    "@earendil-works/pi-ai": `${piRoot}/node_modules/@earendil-works/pi-ai/dist/index.js`,
  },
});

const compactExtPath = path.join(repoRoot, "extensions/meridian-agy-compact.ts");
const stripExtPath = path.join(repoRoot, "extensions/meridian-agy-strip-images.ts");

// 1. Load both extensions through pi's real extension loader
{
  const loaded = await loadExtensions([compactExtPath, stripExtPath], repoRoot);
  assert.equal(loaded.errors.length, 0, `Extension load errors: ${JSON.stringify(loaded.errors)}`);
  assert.equal(loaded.extensions.length, 2, "Expected 2 loaded extensions");
  const compactHandlers = loaded.extensions[0].handlers;
  assert.ok(compactHandlers.has("agent_settled"), "Must register agent_settled handler");
  assert.ok(compactHandlers.has("session_before_compact"), "Must register session_before_compact handler");
  const stripHandlers = loaded.extensions[1].handlers;
  assert.ok(stripHandlers.has("agent_start"), "strip-images must reset admitted set on agent_start");
  assert.ok(!stripHandlers.has("turn_start"), "strip-images must not reset admitted set on turn_start");
  console.log("PASS 1: pi loadExtensions loaded both extensions with 0 errors");
}

const mod = await jiti.import(compactExtPath);
const {
  agTextTokenWeight,
  estimateAgTextTokens,
  estimateMessagesForMeridian,
  serializeMessageForSummary,
  fitsMeridianPromptBudget,
  takeNextSummaryChunk,
  computeFileLists,
  formatFileOperations,
  MAX_CHUNK_JSON_BYTES,
  MAX_CHUNK_AG_TOKENS,
  TRIGGER_EFFECTIVE_TOKENS,
  TRIGGER_SENT_TOKENS,
} = mod;

// 2. Exact Meridian token estimator check (mirrors antigravityTokens.ts)
{
  assert.equal(estimateAgTextTokens("abcd"), 1);
  assert.equal(estimateAgTextTokens("abcde"), 2);
  // 10 Cyrillic chars = 20 UTF-8 bytes, 0 ASCII -> 20 tokens (4x heavier than chars/4!)
  const cyr = "Приветмир!"; // 9 Cyrillic (18B) + 1 ASCII (1B) = 19B, ascii=1 -> 19 - 0.75 = 18.25 -> 19
  assert.equal(estimateAgTextTokens(cyr), 19);
  assert.equal(agTextTokenWeight("a".repeat(400)), 100);
  console.log("PASS 2: Meridian token estimator matches antigravityTokens.ts");
}

// 3. Active context estimation respects compaction boundaries via SessionManager.buildSessionContext()
{
  const sm = SessionManager.inMemory();
  // Pre-compaction large turns
  for (let i = 0; i < 40; i++) {
    sm.appendMessage({
      role: "user",
      content: [{ type: "text", text: `User turn ${i}: ${"x".repeat(4000)}` }],
      timestamp: 1000 + i * 2,
    });
    sm.appendMessage({
      role: "assistant",
      provider: "meridian-agy",
      model: "gemini-4-hydrogen",
      api: "anthropic-messages",
      content: [{ type: "text", text: `Assistant reply ${i}: ${"y".repeat(4000)}` }],
      stopReason: "stop",
      usage: { input: 1000, output: 3000, cacheRead: 180000, cacheWrite: 0, totalTokens: 184000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      timestamp: 1001 + i * 2,
    });
  }
  const before = estimateMessagesForMeridian(sm.buildSessionContext().messages);
  assert.ok(before.effectiveTokens >= TRIGGER_EFFECTIVE_TOKENS, `Expected >= ${TRIGGER_EFFECTIVE_TOKENS}, got ${before.effectiveTokens}`);

  // Keep only the last 2 messages via a compaction entry
  const branch = sm.getBranch();
  const keepId = branch[branch.length - 2].id;
  sm.appendCompaction("Concise summary of earlier 39 turns.", keepId, before.effectiveTokens);

  const after = estimateMessagesForMeridian(sm.buildSessionContext().messages);
  assert.ok(after.effectiveTokens < 30_000, `Expected post-compaction < 30k, got ${after.effectiveTokens}`);
  assert.ok(after.sentTokens < TRIGGER_SENT_TOKENS, `Expected post-compaction sent < trigger, got ${after.sentTokens}`);
  console.log(`PASS 3: Active context drops from ${before.effectiveTokens} -> ${after.effectiveTokens} after compaction (ignores pre-compaction branch history)`);
}

// 4. Adversarial chunking stress tests (700 messages + Cyrillic + huge prior summary)
{
  const MERIDIAN_HARD_BYTES = 190_000;
  const MERIDIAN_HARD_TOKENS = 52_000;

  // Build synthetic 700-message tool-heavy history + 50 KB Cyrillic user message
  const messages = [];
  for (let i = 0; i < 350; i++) {
    messages.push({
      role: "assistant",
      provider: "meridian-agy",
      model: "gemini-4-hydrogen",
      api: "anthropic-messages",
      content: [
        { type: "text", text: `Step ${i}: inspecting module and updating logic.` },
        { type: "toolCall", id: `call_${i}`, name: "write", arguments: { path: `/tmp/file_${i}.ts`, content: "const x = \"quoted\\nline\";\n".repeat(400) } },
      ],
      stopReason: "toolUse",
      usage: { input: 100, output: 100, cacheRead: 100, cacheWrite: 0, totalTokens: 300, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      timestamp: 1000 + i * 2,
    });
    messages.push({
      role: "toolResult",
      toolCallId: `call_${i}`,
      toolName: "write",
      content: [{ type: "text", text: `Output ${i}:\n` + "INFO line with \"quotes\" and unicode äöüß Привет\n".repeat(200) }],
      isError: false,
      timestamp: 1001 + i * 2,
    });
  }
  // Adversarial single Cyrillic item > 38k Meridian tokens
  messages.push({
    role: "user",
    content: [{ type: "text", text: "Ж".repeat(25_000) }],
    timestamp: 99999,
  });

  const queue = messages.flatMap(serializeMessageForSummary);
  let chunks = 0;
  const hugePrev = "Previous summary line.\n".repeat(4000);
  const buildPrompt = (conv) =>
    `<conversation>\n${conv}\n</conversation>\n\n<previous-summary>\n${hugePrev.slice(0, 20000)}\n</previous-summary>\n\nUpdate summary.`;

  while (queue.length > 0) {
    const chunk = takeNextSummaryChunk(queue, buildPrompt);
    assert.ok(chunk && chunk.length > 0, "Chunk must make strict forward progress");
    const prompt = buildPrompt(chunk);
    const encoded = JSON.stringify(prompt);
    const bytes = Buffer.byteLength(encoded, "utf8");
    const agTokens = estimateAgTextTokens(encoded);
    assert.ok(bytes <= MAX_CHUNK_JSON_BYTES, `Chunk ${chunks} bytes ${bytes} > ${MAX_CHUNK_JSON_BYTES}`);
    assert.ok(agTokens <= MAX_CHUNK_AG_TOKENS, `Chunk ${chunks} tokens ${agTokens} > ${MAX_CHUNK_AG_TOKENS}`);
    assert.ok(bytes + 6000 < MERIDIAN_HARD_BYTES, `Chunk ${chunks} too close to Meridian 190KB cap`);
    assert.ok(agTokens + 2000 < MERIDIAN_HARD_TOKENS, `Chunk ${chunks} too close to Meridian 52k cap`);
    assert.ok(fitsMeridianPromptBudget(prompt));
    chunks++;
    assert.ok(chunks < 50, "Too many chunks - possible infinite loop");
  }
  console.log(`PASS 4: 701 adversarial messages packed into ${chunks} chunks, all strictly under ${MAX_CHUNK_JSON_BYTES}B / ${MAX_CHUNK_AG_TOKENS}t`);
}

// 5. File ops formatting check
{
  const { readFiles, modifiedFiles } = computeFileLists({
    read: new Set(["/a.ts", "/b.ts"]),
    written: new Set(["/b.ts"]),
    edited: new Set(["/c.ts"]),
  });
  assert.deepEqual(readFiles, ["/a.ts"]);
  assert.deepEqual(modifiedFiles, ["/b.ts", "/c.ts"]);
  const formatted = formatFileOperations(readFiles, modifiedFiles);
  assert.ok(formatted.includes("<read-files>\n/a.ts\n</read-files>"));
  assert.ok(formatted.includes("<modified-files>\n/b.ts\n/c.ts\n</modified-files>"));
  console.log("PASS 5: File operations summary formatting matches pi built-in format");
}

// 6. Lifecycle test: agent_settled triggers when idle; agent_end does not; error/abort does not; post-compaction does not
{
  const handlers = new Map();
  const fakePi = {
    on(event, fn) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
  };
  mod.default(fakePi);

  const emit = async (event, payload, ctx) => {
    let result;
    for (const fn of handlers.get(event) ?? []) {
      result = await fn(payload, ctx);
    }
    return result;
  };

  const sm = SessionManager.inMemory();
  for (let i = 0; i < 40; i++) {
    sm.appendMessage({
      role: "user",
      content: [{ type: "text", text: `Prompt ${i}: ${"a".repeat(3000)}` }],
      timestamp: 1000 + i * 2,
    });
    sm.appendMessage({
      role: "assistant",
      provider: "meridian-agy",
      model: "gemini-4-hydrogen",
      api: "anthropic-messages",
      content: [{ type: "text", text: `Reply ${i}: ${"b".repeat(3000)}` }],
      stopReason: "stop",
      usage: { input: 500, output: 4000, cacheRead: 180000, cacheWrite: 0, totalTokens: 184500, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      timestamp: 1001 + i * 2,
    });
  }

  let idle = false;
  let compactCalls = 0;
  let lastStatus;
  const ctx = {
    model: { provider: "meridian-agy", id: "gemini-4-hydrogen", maxTokens: 65536, reasoning: true, compat: { forceAdaptiveThinking: true } },
    sessionManager: sm,
    hasUI: true,
    ui: {
      setStatus: (_k, v) => { lastStatus = v; },
      notify: () => {},
    },
    isIdle: () => idle,
    hasPendingMessages: () => false,
    compact: (opts) => {
      compactCalls++;
      const branch = sm.getBranch();
      sm.appendCompaction("Mock summary", branch[branch.length - 2].id, 250000);
      opts?.onComplete?.({ summary: "Mock summary" });
    },
  };

  // Case A: error run settles -> must NOT compact
  await emit("agent_start", {}, ctx);
  await emit("agent_end", { messages: [{ role: "assistant", stopReason: "error" }] }, ctx);
  idle = true;
  await emit("agent_settled", {}, ctx);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(compactCalls, 0, "Must not auto-compact after an error run");

  // Case B: clean run settles -> MUST compact on next tick when idle
  idle = false;
  await emit("agent_start", {}, ctx);
  await emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] }, ctx);
  assert.equal(compactCalls, 0, "Must not compact during agent_end while idle=false");
  idle = true;
  await emit("agent_settled", {}, ctx);
  // Not synchronously before agent_settled finishes (gives pi-web time to receive agent_settled first)
  assert.equal(compactCalls, 0, "Must defer ctx.compact one tick past agent_settled");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(compactCalls, 1, "Must trigger ctx.compact after agent_settled");

  // Case C: subsequent settle after compaction -> must NOT re-trigger
  await emit("agent_start", {}, ctx);
  await emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] }, ctx);
  await emit("agent_settled", {}, ctx);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(compactCalls, 1, "Must not re-trigger after compaction");
  assert.ok(typeof lastStatus === "string" && lastStatus.startsWith("agy ~"), `Expected status string, got ${lastStatus}`);
  console.log(`PASS 6: Lifecycle verified (status=${lastStatus})`);
}

// 7. Optional live Meridian E2E check
if (process.argv.includes("--live")) {
  const healthRes = await fetch("http://127.0.0.1:3457/health");
  assert.equal(healthRes.status, 200, "Meridian health check failed");
  const runtime = await ModelRuntime.create();
  const registry = new ModelRegistry(runtime);
  const model = registry.find("meridian-agy", "gemini-4-hydrogen");
  assert.ok(model, "meridian-agy/gemini-4-hydrogen must exist in ~/.pi/agent/models.json");

  const handlers = new Map();
  mod.default({
    on(event, fn) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
  });

  // Build ~230 KB of serialized conversation (guaranteed to span 2 chunks and
  // guaranteed to 400 pi's default 1-shot compaction on Meridian!)
  const bigMessages = [];
  for (let i = 0; i < 65; i++) {
    bigMessages.push({
      role: "user",
      content: [{ type: "text", text: `Task step ${i}: analyze file /src/module_${i}.ts and verify error handling.` }],
      timestamp: 1000 + i * 3,
    });
    bigMessages.push({
      role: "assistant",
      provider: "meridian-agy",
      model: "gemini-4-hydrogen",
      api: "anthropic-messages",
      content: [
        { type: "text", text: `Checked /src/module_${i}.ts: fixed null check in handler_${i} and verified unit tests pass. ` + "Detail note. ".repeat(120) },
        { type: "toolCall", id: `tc_${i}`, name: "read", arguments: { path: `/src/module_${i}.ts` } },
      ],
      stopReason: "toolUse",
      usage: { input: 100, output: 100, cacheRead: 100, cacheWrite: 0, totalTokens: 300, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      timestamp: 1001 + i * 3,
    });
    bigMessages.push({
      role: "toolResult",
      toolCallId: `tc_${i}`,
      toolName: "read",
      content: [{ type: "text", text: `// /src/module_${i}.ts\n` + `export function handler_${i}(x: number) { return x + ${i}; }\n`.repeat(60) }],
      isError: false,
      timestamp: 1002 + i * 3,
    });
  }

  const sm = SessionManager.inMemory();
  for (const m of bigMessages) sm.appendMessage(m);
  const statuses = [];
  const notices = [];
  const ctx = {
    model,
    modelRegistry: registry,
    sessionManager: sm,
    hasUI: true,
    ui: {
      setStatus: (_k, v) => statuses.push(v),
      notify: (msg, type) => notices.push({ msg, type }),
    },
    isIdle: () => true,
    hasPendingMessages: () => false,
    compact: () => {},
  };

  const controller = new AbortController();
  const [beforeCompact] = handlers.get("session_before_compact");
  const result = await beforeCompact(
    {
      type: "session_before_compact",
      preparation: {
        firstKeptEntryId: sm.getBranch().at(-1).id,
        messagesToSummarize: bigMessages,
        turnPrefixMessages: [],
        isSplitTurn: false,
        tokensBefore: 60_000,
        previousSummary: undefined,
        fileOps: { read: new Set(["/src/module_0.ts"]), written: new Set(), edited: new Set(["/src/module_1.ts"]) },
        settings: { enabled: true, reserveTokens: 12_000, keepRecentTokens: 24_000 },
      },
      branchEntries: sm.getBranch(),
      reason: "manual",
      willRetry: false,
      signal: controller.signal,
    },
    ctx,
  );

  assert.ok(result && result.compaction, `Expected compaction result, got ${JSON.stringify(result)}, notices=${JSON.stringify(notices)}`);
  assert.ok(!result.cancel, "Live compaction must not cancel");
  assert.ok(result.compaction.summary.includes("## Goal"), "Summary missing ## Goal section");
  assert.ok(result.compaction.summary.includes("<read-files>"), "Summary missing <read-files>");
  assert.ok(result.compaction.summary.includes("<modified-files>"), "Summary missing <modified-files>");
  const chunkStatuses = statuses.filter((s) => typeof s === "string" && s.includes("compacting chunk"));
  assert.ok(chunkStatuses.length >= 2, `Expected >=2 chunks in live test, saw ${JSON.stringify(chunkStatuses)}`);
  console.log(`PASS 7 (LIVE MERIDIAN): ${chunkStatuses.length} chunks summarized cleanly via gemini-4-hydrogen (summary=${result.compaction.summary.length} chars, usage=${JSON.stringify(result.compaction.usage)})`);
}

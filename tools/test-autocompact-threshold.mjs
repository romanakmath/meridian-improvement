#!/usr/bin/env node
/**
 * Verification harness for extensions/autocompact-threshold.ts.
 *
 * Offline checks (default):
 *   1. Loads the extension through pi-coding-agent's real jiti loader.
 *   2. Threshold resolution: default, per-model override, opt-out, excluded
 *      provider, small window, env knob, no model.
 *   3. Lifecycle with a fake pi/ctx: compacts once after a clean settle (deferred
 *      one tick past agent_settled), never after an error/abort, never at exactly
 *      the threshold, never twice, never right after a compaction entry, backs off
 *      after failures, respects compaction.enabled and pending messages.
 *
 * Optional live check (`--live`): runs the real pi CLI in RPC mode with ONLY this
 * extension, a tiny threshold and a throwaway --session-dir, sends two large
 * prompts, and expects exactly one compaction after the second `agent_settled`.
 * Costs ~200k tokens on zai/glm-5.3-flash.
 *
 * PI_ROOT=/path/to/pi-coding-agent selects the pi install used for loading
 * (default: the global one). Run it against pi-web's nested install too.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const piRoot =
  process.env.PI_ROOT ?? "/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent";
const extPath = path.join(repoRoot, "extensions/autocompact-threshold.ts");

const require = createRequire(`${piRoot}/package.json`);
const { createJiti } = require("jiti");
const { loadExtensions } = await import(`${piRoot}/dist/core/extensions/loader.js`);

const jiti = createJiti(import.meta.url, {
  alias: {
    "@earendil-works/pi-coding-agent": `${piRoot}/dist/index.js`,
    "@earendil-works/pi-ai": `${piRoot}/node_modules/@earendil-works/pi-ai/dist/index.js`,
  },
});

const tick = () => new Promise((r) => setTimeout(r, 20));

// 1. Real loader
{
  const loaded = await loadExtensions([extPath], repoRoot);
  assert.equal(loaded.errors.length, 0, `Extension load errors: ${JSON.stringify(loaded.errors)}`);
  assert.equal(loaded.extensions.length, 1, "Expected 1 loaded extension");
  const handlers = loaded.extensions[0].handlers;
  for (const event of ["session_start", "session_shutdown", "agent_start", "agent_end", "agent_settled"]) {
    assert.ok(handlers.has(event), `Must register ${event} handler`);
  }
  assert.ok(!handlers.has("session_before_compact"), "Must not intercept summaries (pi default is used)");
  console.log(`PASS 1: pi loadExtensions loaded the extension with 0 errors (${piRoot})`);
}

const mod = await jiti.import(extPath);
const {
  DEFAULT_THRESHOLD_TOKENS,
  resolveThreshold,
  exceedsThreshold,
  isFutileCompactionError,
  ERROR_BACKOFF_MS,
  FUTILE_BACKOFF_MS,
  THRESHOLD_ENV_VAR,
} = mod;

// 2. Threshold resolution
{
  const glm = { provider: "zai", id: "glm-5.4", contextWindow: 1_000_000 };
  const grok = { provider: "xai", id: "grok-4.7", contextWindow: 500_000 };
  const noEnv = { [THRESHOLD_ENV_VAR]: "" };

  assert.deepEqual(resolveThreshold(glm, {}, noEnv), { threshold: 350_000, reason: "default" });
  assert.equal(DEFAULT_THRESHOLD_TOKENS, 350_000);
  assert.deepEqual(resolveThreshold(grok, { "xai/grok-4.7": 400_000 }, noEnv), {
    threshold: 400_000,
    reason: "override",
  });
  assert.deepEqual(resolveThreshold(grok, { "xai/grok-4.7": null }, noEnv), {
    threshold: null,
    reason: "disabled",
  });
  // Excluded category: the Google/Meridian models are owned by meridian-agy-compact.ts
  for (const id of ["gemini-4-hydrogen", "gemini-4-neon", "gemini-helium"]) {
    assert.deepEqual(
      resolveThreshold({ provider: "meridian-agy", id, contextWindow: 480_000 }, { [`meridian-agy/${id}`]: 100 }, noEnv),
      { threshold: null, reason: "excluded" },
      `${id} must stay excluded even with an override entry`,
    );
  }
  // pi's own check is already stricter for small windows
  assert.deepEqual(resolveThreshold({ provider: "deepseek", id: "v4", contextWindow: 200_000 }, {}, noEnv), {
    threshold: null,
    reason: "window-too-small",
  });
  assert.deepEqual(resolveThreshold(grok, { "xai/grok-4.7": 600_000 }, noEnv), {
    threshold: null,
    reason: "window-too-small",
  });
  assert.deepEqual(resolveThreshold({ provider: "x", id: "y" }, {}, noEnv), {
    threshold: 350_000,
    reason: "default",
  }, "unknown window (0/undefined) must not block the default");
  // env knob: test/debug only; a per-model override still wins
  assert.deepEqual(resolveThreshold(glm, {}, { [THRESHOLD_ENV_VAR]: "400000" }), {
    threshold: 400_000,
    reason: "env",
  });
  assert.deepEqual(resolveThreshold(grok, { "xai/grok-4.7": 123_000 }, { [THRESHOLD_ENV_VAR]: "400000" }), {
    threshold: 123_000,
    reason: "override",
  });
  for (const bad of ["abc", "0", "-5", "12.5"]) {
    assert.equal(resolveThreshold(glm, {}, { [THRESHOLD_ENV_VAR]: bad }).threshold, 350_000, `env ${bad} must be ignored`);
  }
  assert.deepEqual(resolveThreshold(undefined, {}, noEnv), { threshold: null, reason: "no-model" });

  assert.equal(exceedsThreshold(350_000, 350_000), false, "equal to threshold is not over it (matches pi shouldCompact)");
  assert.equal(exceedsThreshold(350_001, 350_000), true);
  assert.equal(isFutileCompactionError("Nothing to compact (session too small)"), true);
  assert.equal(isFutileCompactionError("Already compacted"), true);
  assert.equal(isFutileCompactionError("Summarization failed: 500"), false);
  assert.ok(FUTILE_BACKOFF_MS > ERROR_BACKOFF_MS);
  console.log("PASS 2: threshold resolution (default 350k, override, opt-out, excluded, small window, env)");
}

// 3. Lifecycle with a fake pi/ctx
function makeHarness({
  model = { provider: "zai", id: "glm-5.4", contextWindow: 1_000_000 },
  settings = {},
  // A settled run always leaves message entries on the branch.
  branch = [{ type: "message" }],
  tokens = 0,
} = {}) {
  const handlers = new Map();
  const notifications = [];
  mod.default({
    on(event, fn) {
      handlers.set(event, [...(handlers.get(event) ?? []), fn]);
    },
    getSettings: () => settings,
  });

  const state = { tokens, idle: true, pending: false, compactCalls: 0, inFlightOptions: null };
  const ctx = {
    model,
    hasUI: true,
    sessionManager: { getBranch: () => branch },
    getContextUsage: () =>
      state.tokens === null
        ? { tokens: null, contextWindow: model.contextWindow, percent: null }
        : { tokens: state.tokens, contextWindow: model.contextWindow, percent: 0 },
    isIdle: () => state.idle,
    hasPendingMessages: () => state.pending,
    compact: (options) => {
      state.compactCalls++;
      state.inFlightOptions = options;
    },
    ui: { notify: (message, level) => notifications.push({ message, level }) },
  };
  const emit = async (event, payload = {}) => {
    for (const fn of handlers.get(event) ?? []) await fn(payload, ctx);
  };
  /** Simulate what pi does when the run finishes with the given stop reason. */
  const settle = async (stopReason) => {
    await emit("agent_start");
    await emit("agent_end", { messages: [{ role: "assistant", stopReason }] });
    await emit("agent_settled", { aborted: stopReason === "aborted" });
  };
  /** Simulate pi appending the compaction entry and voiding the usage estimate. */
  const complete = () => {
    branch.push({ type: "compaction", summary: "Mock summary" });
    state.tokens = null;
    state.inFlightOptions.onComplete({ summary: "Mock summary" });
  };
  return { state, ctx, emit, settle, complete, notifications, branch };
}

const loggedErrors = [];
const originalError = console.error;
console.error = (...args) => loggedErrors.push(args.join(" "));
try {
  const T = DEFAULT_THRESHOLD_TOKENS;

  // A: error run -> no compaction, even far above the threshold
  let h = makeHarness({ tokens: 500_000 });
  await h.settle("error");
  await tick();
  assert.equal(h.state.compactCalls, 0, "must not compact after an error run");

  // B: aborted run -> no compaction
  h = makeHarness({ tokens: 500_000 });
  await h.settle("aborted");
  await tick();
  assert.equal(h.state.compactCalls, 0, "must not compact after an aborted run");

  // C: clean run exactly at the threshold -> no compaction
  h = makeHarness({ tokens: T });
  await h.settle("stop");
  await tick();
  assert.equal(h.state.compactCalls, 0, "must not compact at exactly the threshold");

  // D: clean run one token over -> exactly one compaction, deferred one tick
  h = makeHarness({ tokens: T + 1 });
  await h.settle("stop");
  assert.equal(h.state.compactCalls, 0, "must defer ctx.compact one tick past agent_settled");
  await tick();
  assert.equal(h.state.compactCalls, 1, "must compact after a clean settle above the threshold");

  // E: in flight -> a second settle must not start a second compaction
  await h.settle("stop");
  await tick();
  assert.equal(h.state.compactCalls, 1, "must not compact while a compaction is in flight");
  h.complete();

  // F: right after a compaction -> unknown tokens, then an over-threshold settle with the
  // compaction as last entry -> must not loop
  h = makeHarness({ tokens: null, branch: [{ type: "compaction" }] });
  await h.settle("stop");
  await tick();
  assert.equal(h.state.compactCalls, 0, "must skip when the token estimate is unknown");
  h.state.tokens = T + 50_000;
  await h.settle("stop");
  await tick();
  assert.equal(h.state.compactCalls, 0, "must not re-trigger while the last entry is a compaction");
  h.branch.push({ type: "message" });
  await h.settle("stop");
  await tick();
  assert.equal(h.state.compactCalls, 1, "must trigger again once new content follows the compaction");

  // G: pending message / busy at the tick -> skip, and no retry without a new settle
  h = makeHarness({ tokens: T + 1 });
  h.state.pending = true;
  await h.settle("stop");
  await tick();
  assert.equal(h.state.compactCalls, 0, "must skip when a message is pending");
  h.state.pending = false;
  h.state.idle = false;
  await h.settle("stop");
  await tick();
  assert.equal(h.state.compactCalls, 0, "must skip when not idle");
  h.state.idle = true;
  await tick();
  assert.equal(h.state.compactCalls, 0, "a skipped schedule is not retried without a new settle");
  await h.settle("stop");
  await tick();
  assert.equal(h.state.compactCalls, 1);

  // H: model switched within the deferred tick -> decided again with the new model
  h = makeHarness({ tokens: T + 1 });
  await h.settle("stop");
  h.ctx.model = { provider: "meridian-agy", id: "gemini-4-hydrogen", contextWindow: 480_000 };
  await tick();
  assert.equal(h.state.compactCalls, 0, "must not compact a model that was switched to the excluded category");

  // I: excluded category never compacts, whatever the size
  h = makeHarness({ model: { provider: "meridian-agy", id: "gemini-4-neon", contextWindow: 480_000 }, tokens: 900_000 });
  await h.settle("stop");
  await tick();
  assert.equal(h.state.compactCalls, 0, "meridian-agy models belong to meridian-agy-compact.ts");

  // J: compaction.enabled=false (pi-web's auto-compaction toggle) is honoured
  h = makeHarness({ tokens: T + 1, settings: { compaction: { enabled: false } } });
  await h.settle("stop");
  await tick();
  assert.equal(h.state.compactCalls, 0, "must respect compaction.enabled=false");

  // K: failure -> warning + backoff; a cancelled compaction is silent and does not back off
  h = makeHarness({ tokens: T + 1 });
  await h.settle("stop");
  await tick();
  h.state.inFlightOptions.onError(new Error("Summarization failed: 500"));
  assert.deepEqual(h.notifications, [{ message: "Auto-compaction failed: Summarization failed: 500", level: "warning" }]);
  assert.equal(loggedErrors.length, 1, "must log the failure");
  assert.ok(loggedErrors[0].includes("[autocompact-threshold]"), loggedErrors[0]);
  assert.ok(loggedErrors[0].includes(`${T + 1} tokens > ${T}`), "log must name the context size and threshold");
  await h.settle("stop");
  await tick();
  assert.equal(h.state.compactCalls, 1, "must back off after a failure");
  h.notifications.length = 0;
  loggedErrors.length = 0;

  h = makeHarness({ tokens: T + 1 });
  await h.settle("stop");
  await tick();
  h.state.inFlightOptions.onError(new Error("Compaction cancelled"));
  assert.deepEqual(h.notifications, [], "a cancelled compaction is silent");
  assert.deepEqual(loggedErrors, [], "a cancelled compaction is not logged");
  await h.settle("stop");
  await tick();
  assert.equal(h.state.compactCalls, 2, "no back-off after a cancellation: the next clean settle retries");

  // L: "Nothing to compact" is reported as futile (long back-off), not retried on the next settle
  h = makeHarness({ tokens: T + 1 });
  await h.settle("stop");
  await tick();
  h.state.inFlightOptions.onError(new Error("Nothing to compact (session too small)"));
  assert.equal(h.notifications[0].level, "warning");
  await h.settle("stop");
  await tick();
  assert.equal(h.state.compactCalls, 1, "must not retry a futile compaction immediately");

  // M: successful compaction clears the in-flight guard
  h = makeHarness({ tokens: T + 1 });
  await h.settle("stop");
  await tick();
  h.complete();
  h.branch.push({ type: "message" });
  h.state.tokens = T + 1;
  await h.settle("stop");
  await tick();
  assert.equal(h.state.compactCalls, 2, "must be able to compact again after a completed one");

  // N: agent_start cancels a scheduled compaction (a new run began within the tick)
  h = makeHarness({ tokens: T + 1 });
  await h.settle("stop");
  await h.emit("agent_start");
  await tick();
  assert.equal(h.state.compactCalls, 0, "a scheduled compaction must be cancelled by agent_start");

  console.log("PASS 3: lifecycle (clean settle triggers once, error/abort/pending/disabled do not, back-off)");
} finally {
  console.error = originalError;
}

// 4. Optional live end-to-end check through the real pi CLI in RPC mode
if (process.argv.includes("--live")) {
  const piBin = process.env.PI_BIN ?? "/opt/homebrew/bin/pi";
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "autocompact-live-"));
  // Each filler message is ~45k tokens as counted by Z.ai (pi estimates chars/4,
  // so the real count is higher; keep wide margins). Run 1 carries one filler
  // (~45k), run 2 two fillers (~90k): 60k separates them as long as the system
  // prompt is under ~15k tokens (asserted below after run 1).
  const THRESHOLD = 60_000;
  const filler = (seed) =>
    `Ignore the following reference text and reply with the single word OK.\n\n<reference>\n${(
      seed + " lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. "
    ).repeat(2_000)}\n</reference>`;

  const child = spawn(
    piBin,
    [
      "--mode",
      "rpc",
      "--no-extensions", // only the extension under test (disables ~/.pi/agent/extensions and packages)
      "--no-skills",
      "--no-prompt-templates",
      "--no-context-files",
      "--extension",
      extPath,
      "--session-dir",
      sessionDir,
      "--model",
      "zai/glm-5.3-flash",
      "--thinking",
      "low",
    ],
    {
      cwd: repoRoot,
      env: { ...process.env, [THRESHOLD_ENV_VAR]: String(THRESHOLD) },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  child.stderr.on("data", (d) => process.stderr.write(`[pi stderr] ${d}`));

  const events = [];
  const waiters = [];
  let cursor = 0; // events before this index were already consumed by an earlier wait
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  // One continuous reader: several `for await` loops over the same interface would
  // close it on early exit, so waiters are served from this single "line" handler.
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const record = JSON.parse(line);
    events.push(record);
    for (const waiter of waiters.splice(0)) {
      if (waiter.predicate(record)) {
        cursor = events.length;
        waiter.resolve(record);
      } else {
        waiters.push(waiter);
      }
    }
  });
  const waitFor = (predicate, label, timeoutMs = 240_000) => {
    const existing = events.slice(cursor).find(predicate);
    if (existing) {
      cursor = events.indexOf(existing) + 1;
      return Promise.resolve(existing);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = waiters.findIndex((w) => w.resolve === resolve);
        if (index >= 0) waiters.splice(index, 1);
        reject(new Error(`Timed out waiting for ${label}; saw ${events.map((e) => e.type).join(",")}`));
      }, timeoutMs);
      waiters.push({
        predicate,
        resolve: (record) => {
          clearTimeout(timer);
          resolve(record);
        },
      });
    });
  };
  const send = (command) => child.stdin.write(`${JSON.stringify(command)}\n`);

  try {
    send({ id: "s", type: "get_state" });
    await waitFor((r) => r.type === "response" && r.id === "s", "get_state response", 60_000);

    send({ id: "p1", type: "prompt", message: filler("alpha") });
    const settled1 = await waitFor((r) => r.type === "agent_settled", "first agent_settled");
    assert.notEqual(settled1.aborted, true, "run 1 must settle cleanly");
    const lastEnd1 = events.filter((e) => e.type === "agent_end").at(-1);
    const context1 = lastEnd1.messages.at(-1).usage;
    const contextTokens1 = (context1.input ?? 0) + (context1.output ?? 0) + (context1.cacheRead ?? 0) + (context1.cacheWrite ?? 0);
    console.log(`  run 1 context: ${contextTokens1} tokens (threshold ${THRESHOLD})`);
    assert.ok(contextTokens1 < THRESHOLD, `run 1 must stay below the threshold; raise THRESHOLD above ${contextTokens1}`);
    await tick();
    assert.equal(events.filter((e) => e.type === "compaction_start").length, 0, "no compaction below the threshold");

    send({ id: "p2", type: "prompt", message: filler("beta") });
    const settled2 = await waitFor((r) => r.type === "agent_settled", "second agent_settled");
    assert.notEqual(settled2.aborted, true, "run 2 must settle cleanly");
    const compactionStart = await waitFor((r) => r.type === "compaction_start", "compaction_start", 240_000);
    assert.equal(compactionStart.reason, "manual", "ctx.compact() enters through the manual path");
    const settleIndex = events.indexOf(settled2);
    assert.ok(
      settleIndex < events.indexOf(compactionStart),
      "pi-web relies on agent_settled arriving before compaction_start",
    );
    const compactionEnd = await waitFor((r) => r.type === "compaction_end", "compaction_end", 240_000);
    assert.notEqual(compactionEnd.aborted, true, "compaction must not be aborted");
    assert.equal(compactionEnd.errorMessage, undefined);
    await tick();
    assert.equal(events.filter((e) => e.type === "compaction_start").length, 1, "exactly one compaction");

    child.stdin.end();
    await new Promise((resolve) => child.on("exit", resolve));

    const sessionFile = fs.readdirSync(sessionDir).find((f) => f.endsWith(".jsonl"));
    const entries = fs
      .readFileSync(path.join(sessionDir, sessionFile), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const compactions = entries.filter((e) => e.type === "compaction");
    assert.equal(compactions.length, 1, "one compaction entry persisted");
    assert.ok(compactions[0].tokensBefore > THRESHOLD, `tokensBefore=${compactions[0].tokensBefore} must exceed ${THRESHOLD}`);
    assert.ok(compactions[0].summary.length > 50, "summary must be non-trivial");
    assert.equal(compactions[0].fromHook, false, "pi's default summarizer is used for non-Meridian models");
    console.log(
      `PASS 4: live pi RPC E2E: agent_settled -> compaction_start -> compaction_end (tokensBefore=${compactions[0].tokensBefore}, summary ${compactions[0].summary.length} chars)`,
    );
  } finally {
    child.stdin.end();
    child.kill();
    fs.rmSync(sessionDir, { recursive: true, force: true });
  }
}

console.log("All checks passed");

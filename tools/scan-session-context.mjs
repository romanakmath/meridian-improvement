#!/usr/bin/env node
/**
 * Report context growth and compactions per pi session: which models ran, the
 * largest context each reached (from provider usage) and how many compaction
 * entries exist. Use it to find sessions that grew past the auto-compaction
 * threshold without compacting.
 *
 *   node tools/scan-session-context.mjs              # all ~/.pi/agent/sessions/*, flag >= 300k
 *   node tools/scan-session-context.mjs --min 350000 # flag sessions at/above the threshold
 *   node tools/scan-session-context.mjs ~/.pi/agent/sessions/<group>/...
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const args = process.argv.slice(2);
let min = 300_000;
if (args[0] === "--min") {
  min = Number(args[1]);
  args.splice(0, 2);
}
const defaultRoot = path.join(os.homedir(), ".pi/agent/sessions");
const roots = args.length > 0 ? args : fs.existsSync(defaultRoot) ? fs.readdirSync(defaultRoot).map((d) => path.join(defaultRoot, d)) : [];

const files = [];
for (const root of roots) {
  if (!fs.existsSync(root)) continue;
  if (fs.statSync(root).isFile()) files.push(root);
  else for (const f of fs.readdirSync(root)) if (f.endsWith(".jsonl")) files.push(path.join(root, f));
}

const rows = [];
for (const file of files) {
  const models = new Map();
  let compactions = 0;
  let lastTokensBefore = null;
  const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.type === "compaction") {
      compactions++;
      lastTokensBefore = entry.tokensBefore;
    }
    const message = entry.type === "message" ? entry.message : undefined;
    if (message?.role !== "assistant" || message.stopReason === "error") continue;
    const usage = message.usage ?? {};
    const context = (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
    const key = `${message.provider}/${message.model}`;
    const stats = models.get(key) ?? { replies: 0, maxContext: 0 };
    stats.replies++;
    stats.maxContext = Math.max(stats.maxContext, context);
    models.set(key, stats);
  }
  const maxContext = Math.max(0, ...[...models.values()].map((s) => s.maxContext));
  rows.push({ file, bytes: fs.statSync(file).size, models, compactions, lastTokensBefore, maxContext });
}

rows.sort((a, b) => b.maxContext - a.maxContext);
for (const r of rows) {
  const flagged = r.maxContext >= min && r.compactions === 0;
  const detail = [...r.models.entries()]
    .map(([key, s]) => `${key} ${Math.round(s.maxContext / 1000)}k/${s.replies} replies`)
    .join(" | ");
  console.log(
    `${flagged ? "OVER  " : "      "}${String(Math.round(r.maxContext / 1000)).padStart(5)}k  compactions=${String(r.compactions).padEnd(2)}${
      r.lastTokensBefore !== null ? ` (last at ${Math.round(r.lastTokensBefore / 1000)}k)` : ""
    }  ${(r.bytes / 1e6).toFixed(1).padStart(6)}MB  ${path.basename(r.file)}`,
  );
  if (r.maxContext >= min || r.compactions > 0) console.log(`         ${detail}`);
}
const flaggedCount = rows.filter((r) => r.maxContext >= min && r.compactions === 0).length;
console.log(`\n${rows.length} sessions, ${flaggedCount} reached >= ${min} context tokens without any compaction`);

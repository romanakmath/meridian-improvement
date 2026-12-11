# meridian-improvement

Reproducible setup for the pi → Meridian → agy bridge (Google AI Pro models
Neon / Carbon / Hydrogen in pi and pi-web). This repo documents the whole
stack and holds every local artifact, so it can be rebuilt after an upgrade
or on a new machine.

**Policy: no patches to Meridian's dist bundle.** Dist patches die on every
`npm install -g @rynfar/meridian` and upstream fixes real bugs within days.
All customization uses supported mechanisms: env vars, the official plugin
API, and pi-side model config. If a Meridian bug bites, report it upstream
(github.com/rynfar/meridian) instead of patching.

## Stack (verified working 2026-12-07)

| Component | Version | Notes |
|---|---|---|
| Meridian (`@rynfar/meridian`) | 1.97.0 | global npm, **stock, no patches**; validates agy exactly `1.5.13` |
| agy (Antigravity CLI) | 1.5.13 | pinned; NOT from brew (cask only has newest). See `bin/install-agy-pin.sh` |
| pi / pi-web | current | pi-web on 127.0.0.1:30141 via launchd `com.agegr.pi-web` |
| Meridian endpoint | 127.0.0.1:3457 | Anthropic-messages API; `/health`, `/v1/models` |

## Files

- `bin/meridian-agy-launch.sh` — launchd entry point; sets
  `MERIDIAN_AGY_ALLOW_TOOL_BRIDGE=1` (images/PDFs), `MERIDIAN_AGY_ADAPT_THINKING_BUDGETS=1`,
  `MERIDIAN_AGY_PLUGIN_PATHS` (effort plugin), `MERIDIAN_AGY_STATE_PATH`.
- `bin/meridian-agy-family-effort.mjs` — official plugin hook: rewrites bare
  family ids (`gemini-4-neon`) to effort slugs (`gemini-4-neon-xhigh`) from the
  request's effort config, so pi's thinking button selects the effort.
- `LaunchAgents/com.roman.meridian-agy.plist` — runs the launch script as a
  user agent; logs to `~/Library/Logs/meridian/`.
- `bin/install-agy-pin.sh` — installs agy 1.5.13 from Google's official
  tarball (sha256-checked, `darwin-arm` path), wraps `/opt/homebrew/bin/agy`,
  sets `uchg` on binary + wrapper so agy's self-updater cannot replace them
  in place. **Never `brew install --cask antigravity-cli`** — it shadows
  the pin with the newest version and Meridian refuses to start.
- `tools/strip-session-images.py` — emergency surgery: removes embedded base64
  images from a pi session jsonl (replaces with stubs naming the on-disk file),
  when a session's resent payload exceeds transport limits.
- `bin/meridian-agy-patch-usage.sh` — launch-time fix: do not sum agy's
  per-step `cache_read` (cap at 180k). Re-applied on every start so an npm
  upgrade does not silently restore the 409. Refuses to start if the pattern
  is gone.
- `extensions/meridian-agy-compact.ts` — pi extension. Copy to
  `~/.pi/agent/extensions/`. Compacts meridian-agy threads when the history pi
  will resend passes 160k tokens, in a slice small enough for Meridian.
- `extensions/meridian-agy-strip-images.ts` — pi extension. Copy to
  `~/.pi/agent/extensions/`. On every request, drops page-render images from
  earlier turns (keeps at most 4 from the current turn) and caps huge tool
  results. A prompt cannot do this: pi resends stored base64 itself. Also
  caps `cacheRead` on each stored meridian-agy reply (`message_end`) so pi
  never clamps `max_tokens` on a later continuation (playbook 3b).

## pi-side config (outside this repo)

- `~/.pi/agent/models.json` — provider `meridian-agy` with bare family models
  `gemini-4-neon` / `gemini-4-carbon` / `gemini-4-hydrogen`, `compat.forceAdaptiveThinking: true`
  (lets the thinking button pick real effort incl. Neon xhigh; Carbon has no
  xhigh on AI Pro), and **`contextWindow: 480000`** (Meridian's real budget).
  Reference copy: `examples/pi-models-meridian-agy.json`.
- `~/.pi/agent/settings.json` — thinking-level pins per model; compaction
  overrides in `examples/pi-settings-compaction.json`.

## Recovery playbook (learned 2026-12-02 … 12-07)

1. **413 "Request exceeds 8 MiB"** — Meridian's hard body cap, fired before
   anything else. Session history carries megabytes of base64 (images/PDFs).
   Prevention: `extensions/meridian-agy-strip-images.ts` (loaded from
   `~/.pi/agent/extensions/`). Recovery for a session already over the cap:
   `tools/strip-session-images.py`, then restart pi-web, then continue.
   Restart is required: the running process resends its in-memory copy and
   can overwrite the stripped file.
2. **409 "tool result was already consumed"** — a failed turn (timeout/5xx)
   consumed tool results; ≤1.94.0 didn't allow retries, 1.95+ records
   interrupted continuations. If it still appears: reload the session, start a
   new one if the reply is missing; never retry a consumed turn.
3. **409 "Pending Antigravity tool continuation changed its model, session or
   execution controls"** — Meridian summed agy's per-step `cache_read` and pi
   treated that sum as the current context. Above ~410k, pi shrinks
   `max_tokens` on the tool continuation and Meridian rejects the contract
   change. Fix: `bin/meridian-agy-patch-usage.sh` (applied by the launch
   script) keeps the largest step and caps it at 180k, so a 480k window never
   crosses the clamp line. Do not raise `contextWindow` to hide this.
   **Seen again 2026-12-07, twice over.** (a) The Meridian process had been
   up since Dec 4 and was still running the unpatched code from memory
   (`cacheRead` climbed to 500568 in the session). The patch edits a file;
   only a restart makes it live: check `ps -o lstart -p $(launchctl print
   "gui/$(id -u)/com.roman.meridian-agy" | awk '/pid =/{print $3}')` against
   the dist mtime, then `launchctl kickstart -k "gui/$(id -u)/com.roman.meridian-agy"`.
   (b) **Restarting Meridian does NOT repair the session.** pi's context
   estimate (`estimateContextTokens`) trusts the usage stored on the last
   good assistant message. With `cacheRead: 500568` stored there, every new
   request in that session is sent with `max_tokens` clamped to 1; the model
   still answers (Meridian treats `max_tokens` as advisory), that reply
   reports a small usage, and the tool continuation is sent with `max_tokens`
   65536 → contract change → 409. Every retry forks from the same poisoned
   parent, so it 409s forever. Fix: cap `cacheRead` (and recompute
   `totalTokens`) on stored meridian-agy assistant usages, then SIGKILL and
   restart pi-web so it reloads the file. Prevention: the `message_end` hook
   in `meridian-agy-strip-images.ts` caps each stored reply at 180k. Verify
   with the estimator: the next request must yield `max_tokens == 65536`.
4. **400 "prompt is too long: newest complete turn exceeds …"** — not the
   480k context budget. Meridian will not send agy a single prompt over
   **190 KB / ~52k estimated tokens** (`AG_MAX_PROMPT_BYTES`, step token cap).
   Pi compaction serializes everything it wants summarized into **one user
   message**, which Meridian cannot split. Built-in compaction therefore keeps
   the last 130k tokens and summarizes only the overflow, with a small summary
   output cap (`reserveTokens: 12000`). `extensions/meridian-agy-compact.ts`
   runs that compact when the history pi will resend passes 160k tokens, after
   the turn has finished (not mid-tool). Values:
   `examples/pi-settings-compaction.json`.
5. **After ANY manual session-file edit: restart pi-web**
   (`launchctl kickstart -k "gui/$(id -u)/com.agegr.pi-web"`) — the running
   process keeps the old history in memory and will overwrite or resend it.
   The same holds for Meridian after a dist patch or an `npm install`: a
   patched file does not change a running process (see 3).
6. **A `context` hook must be stable within a turn.** Meridian binds a pending
   tool continuation to the exact history it delivered (`historyKey`) and to
   its execution contract. Any request-time rewrite that changes an already-
   delivered prefix between the tool call and its continuation is a 409.
   `meridian-agy-strip-images.ts` therefore decides each image's fate once per
   turn (`turn_start` resets the admitted set) instead of sliding a window.
7. **503 "Unsupported agy version 1.5.26; this Meridian build validates agy
   1.5.13"** (2026-12-08) — agy's self-updater replaced the binary *inside*
   the pinned dir in place (`AGY_CLI_DISABLE_AUTO_UPDATE=true` did not stop
   it): the pin guarded the path, not the bytes. Same morning Google renamed
   the tarball dir `darwin-arm64` → `darwin-arm`, so the old pin script 404'd
   and looked like the version was gone. Fix (script rewritten):
   `bin/install-agy-pin.sh` re-installs sha256-verified 1.5.13 (URL under
   `darwin-arm`, bash-3.2 compatible, sets `uchg` on binary + wrapper so the
   updater cannot overwrite them), then restart meridian and confirm
   `/health` shows `cliVersion: 1.5.13`. To move deliberately: unlock with
   `chflags nouchg`, install the target version, add its build number + sha
   to the script's case, and use a Meridian whose gate validates it.

## Upstream bugs to report (not patched here)

- **Meridian**: `cache_read_input_tokens` is a per-step sum (incl. history
  priming), not the prompt's cached size. Clients using Anthropic semantics
  (context = input + cacheRead) get inflated context. Should report the final
  step's values.
- **pi-ai** `clampMaxTokensToContext`: changes `max_tokens` between a tool
  call and its continuation whenever the estimate crosses the clamp line.
  Proxies with strict continuation contracts (Meridian) reject that. Keep
  `max_tokens` stable within a turn, or let Meridian tolerate it.

## Upgrade procedure

```
npm install -g @rynfar/meridian@latest   # dist patches would be lost — we have none
launchctl kickstart -k "gui/$(id -u)/com.roman.meridian-agy"
curl -s http://127.0.0.1:3457/health     # check version + cli 1.5.13 gate
```

If a future Meridian requires a different agy version: update the pin via
`bin/install-agy-pin.sh <version>` (add its build number + sha256 from
homebrew-cask history first), never by patching Meridian's gate.

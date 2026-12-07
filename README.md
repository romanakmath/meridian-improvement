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
  tarball (sha256-checked), wraps `/opt/homebrew/bin/agy`, disables agy
  self-update. **Never `brew install --cask antigravity-cli`** — it shadows
  the pin with the newest version and Meridian refuses to start.
- `tools/strip-session-images.py` — emergency surgery: removes embedded base64
  images from a pi session jsonl (replaces with stubs naming the on-disk file),
  when a session's resent payload exceeds transport limits.

## pi-side config (outside this repo)

- `~/.pi/agent/models.json` — provider `meridian-agy` with bare family models
  `gemini-4-neon` / `gemini-4-carbon` / `gemini-4-hydrogen`, contextWindow
  480000, `compat.forceAdaptiveThinking: true` (lets the thinking button pick
  real effort incl. Neon xhigh; Carbon has no xhigh on AI Pro).
- `~/.pi/agent/settings.json` — thinking-level pins per model.

## Recovery playbook (learned 2026-12-02 … 12-07)

1. **413 "Request exceeds 8 MiB"** — Meridian's hard body cap, fired before
   anything else. Session history carries megabytes of base64 (images/PDFs).
   Fix: `tools/strip-session-images.py`, then restart pi-web, then continue.
2. **409 "tool result was already consumed"** — a failed turn (timeout/5xx)
   consumed tool results; ≤1.94.0 didn't allow retries, 1.95+ records
   interrupted continuations. If it still appears: reload the session, start a
   new one if the reply is missing; never retry a consumed turn.
3. **409 "changed its model, session or execution controls"** — model/thinking
   switched between tool-call delivery and the result. Turn is dead; send a
   fresh message, never retry. Don't switch models mid-tool-round.
4. **400 "prompt is too long: newest complete turn exceeds …"** — not the
   480k context budget. Meridian will not send agy a single prompt over
   **190 KB / ~52k estimated tokens** (`AG_MAX_PROMPT_BYTES`, step token cap).
   Pi compaction serializes everything it wants summarized into **one user
   message**, which Meridian cannot split. A large `reserveTokens` only makes
   Pi compact earlier; it does not shrink that message. For the 480k
   meridian-agy models, keep `reserveTokens` near 20000 and set
   `keepRecentTokens` near 445000 so each summary covers ~15k tokens
   (~60 KB) and the previous summary stays small enough for the next one.
   Live values: `examples/pi-settings-compaction.json` (merge into
   `~/.pi/agent/settings.json`).
5. **After ANY manual session-file edit: restart pi-web**
   (`launchctl kickstart -k "gui/$(id -u)/com.agegr.pi-web"`) — the running
   process keeps the old history in memory and will overwrite or resend it.

## Upgrade procedure

```
npm install -g @rynfar/meridian@latest   # dist patches would be lost — we have none
launchctl kickstart -k "gui/$(id -u)/com.roman.meridian-agy"
curl -s http://127.0.0.1:3457/health     # check version + cli 1.5.13 gate
```

If a future Meridian requires a different agy version: update the pin via
`bin/install-agy-pin.sh <version>` (add its build number + sha256 from
homebrew-cask history first), never by patching Meridian's gate.

#!/bin/bash
# LaunchAgent wrapper: Meridian bridge to Antigravity (agy) for pi.
# Service: com.roman.meridian-agy · Port 3457 · Log: ~/Library/Logs/meridian/
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
export MERIDIAN_BACKEND=antigravity
export MERIDIAN_AGY_ALLOW_TOOL_BRIDGE=1
export MERIDIAN_AGY_ADAPT_THINKING_BUDGETS=1
export MERIDIAN_AGY_PLUGIN_PATHS='["/Users/roman/bin/meridian-agy-family-effort.mjs"]'
export MERIDIAN_AGY_STATE_PATH="$HOME/.local/state/meridian/antigravity.sqlite"
export MERIDIAN_PORT=3457
/Users/roman/bin/meridian-agy-patch-usage.sh
exec /opt/homebrew/bin/node /opt/homebrew/lib/node_modules/@rynfar/meridian/dist/cli.js

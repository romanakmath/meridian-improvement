/**
 * Auto-compact meridian-agy threads on the history pi will resend, not on
 * Meridian's trimmed usage. Each pass summarizes only the overflow above
 * keepRecentTokens (settings.json), which stays under Meridian's one-message cap.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const TRIGGER_TOKENS = 160_000;

function textLength(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (!Array.isArray(value)) return 0;
  let chars = 0;
  for (const block of value) {
    if (!block || typeof block !== "object") continue;
    const part = block as { type?: string; text?: string; thinking?: string; name?: string; arguments?: unknown };
    if (part.type === "text") chars += part.text?.length ?? 0;
    else if (part.type === "thinking") chars += part.thinking?.length ?? 0;
    else if (part.type === "toolCall") chars += (part.name?.length ?? 0) + JSON.stringify(part.arguments ?? {}).length;
    else if (part.type === "image") chars += 64;
  }
  return chars;
}

function estimateBranchTokens(entries: readonly { type?: string; summary?: string; message?: { content?: unknown } }[]): number {
  let chars = 0;
  for (const entry of entries) {
    if (entry.type === "compaction" && entry.summary) chars += entry.summary.length;
    if (entry.message) chars += textLength(entry.message.content);
  }
  return Math.ceil(chars / 4);
}

export default function (pi: ExtensionAPI) {
  let inFlight = false;
  let backoffUntil = 0;

  pi.on("agent_end", (event, ctx) => {
    if (event.willRetry) return;
    if (ctx.model?.provider !== "meridian-agy") return;
    if (inFlight || !ctx.isIdle() || ctx.hasPendingMessages()) return;
    if (Date.now() < backoffUntil) return;

    const tokens = estimateBranchTokens(ctx.sessionManager.getBranch() as never);
    if (tokens < TRIGGER_TOKENS) return;

    inFlight = true;
    ctx.compact({
      onComplete: () => {
        inFlight = false;
      },
      onError: () => {
        inFlight = false;
        backoffUntil = Date.now() + 30 * 60 * 1000;
      },
    });
  });
}

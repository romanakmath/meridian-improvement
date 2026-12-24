/**
 * Auto-compaction at an absolute context threshold for every model that is not
 * a Meridian one.
 *
 * Why: pi's built-in check is relative to the model's declared window
 * (`contextTokens > contextWindow - reserveTokens`, default reserve 16,384).
 * A model configured with a 1M window (GLM 5.4, Qwen 3.8 Max) therefore runs to
 * ~984k tokens and a 500k model to ~484k before pi compacts, far past the ~350k
 * where long contexts get slow, expensive and unfocused. One `reserveTokens`
 * value cannot express a single absolute threshold for different windows, and
 * `compaction.modelOverrides` would need an entry for every model in the catalogue.
 *
 * Two categories:
 *   - `meridian-agy/*` (our Google models): NOT handled here. meridian-agy-compact.ts
 *     owns them with a Meridian-specific estimator and chunked summaries.
 *   - everything else: compact once the active context exceeds
 *     DEFAULT_THRESHOLD_TOKENS. A single model can be tuned or opted out via
 *     MODEL_THRESHOLD_OVERRIDES ("provider/modelId" -> tokens, or null).
 *
 * Trigger: `agent_settled`, i.e. after the run and any automatic recovery have
 * fully settled (inside `agent_end` ctx.isIdle() is still false, so a compaction
 * requested there is refused). The call is deferred one tick so pi-web receives
 * `agent_settled` before `compaction_start`. The context size comes from
 * ctx.getContextUsage(): the same estimate pi uses for its own check and pi-web
 * shows in the header. pi's built-in overflow recovery stays untouched as the
 * backstop for a single run that outgrows its window.
 *
 * `compaction.enabled: false` in settings (pi-web's auto-compaction toggle) is
 * respected exactly like pi's built-in check. A failed compaction backs off.
 *
 * Copy to ~/.pi/agent/extensions/ and restart pi-web (or run /reload).
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Compact once the active context exceeds this many tokens (default category). */
export const DEFAULT_THRESHOLD_TOKENS = 350_000;

/**
 * Per-model thresholds keyed by exact `provider/modelId` (case-sensitive).
 * A number replaces the default for that model; `null` opts the model out of
 * this extension (pi's built-in check still applies). Missing key -> default.
 */
export const MODEL_THRESHOLD_OVERRIDES: Readonly<Record<string, number | null>> = {
  // "xai/grok-4.7": 400_000,
};

/** Providers with their own compaction logic (meridian-agy-compact.ts). */
export const EXCLUDED_PROVIDERS: readonly string[] = ["meridian-agy"];

/** Debug/test knob: replaces DEFAULT_THRESHOLD_TOKENS when set to a positive integer. */
export const THRESHOLD_ENV_VAR = "PI_AUTOCOMPACT_THRESHOLD_TOKENS";

export const ERROR_BACKOFF_MS = 60_000;
/** Retrying after "Nothing to compact" / "Already compacted" is futile until new content arrives. */
export const FUTILE_BACKOFF_MS = 10 * 60_000;

export interface ThresholdModel {
  provider: string;
  id: string;
  contextWindow?: number;
}

export type ThresholdReason =
  | "no-model"
  | "excluded"
  | "disabled"
  | "override"
  | "env"
  | "default"
  | "window-too-small";

export interface ThresholdDecision {
  /** Token threshold for this extension, or null when it never compacts this model. */
  threshold: number | null;
  reason: ThresholdReason;
}

function envThreshold(env: NodeJS.ProcessEnv): number | null {
  const raw = env[THRESHOLD_ENV_VAR];
  if (raw === undefined || raw.trim() === "") return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * Resolve the threshold this extension applies to `model`.
 *
 * A model whose declared window is not larger than the threshold is left to pi's
 * own check, which is already at least as strict (`window - reserveTokens`).
 */
export function resolveThreshold(
  model: ThresholdModel | undefined,
  overrides: Readonly<Record<string, number | null>> = MODEL_THRESHOLD_OVERRIDES,
  env: NodeJS.ProcessEnv = process.env,
): ThresholdDecision {
  if (!model) return { threshold: null, reason: "no-model" };
  if (EXCLUDED_PROVIDERS.includes(model.provider)) {
    return { threshold: null, reason: "excluded" };
  }
  const override = overrides[`${model.provider}/${model.id}`];
  if (override === null) return { threshold: null, reason: "disabled" };

  let threshold: number;
  let reason: ThresholdReason;
  if (typeof override === "number") {
    threshold = override;
    reason = "override";
  } else {
    const fromEnv = envThreshold(env);
    if (fromEnv !== null) {
      threshold = fromEnv;
      reason = "env";
    } else {
      threshold = DEFAULT_THRESHOLD_TOKENS;
      reason = "default";
    }
  }

  const contextWindow = model.contextWindow ?? 0;
  if (contextWindow > 0 && contextWindow <= threshold) {
    return { threshold: null, reason: "window-too-small" };
  }
  return { threshold, reason };
}

/** Same strict comparison as pi's shouldCompact(): equal to the threshold is not over it. */
export function exceedsThreshold(tokens: number, threshold: number): boolean {
  return tokens > threshold;
}

export function isFutileCompactionError(message: string): boolean {
  return /Nothing to compact|Already compacted/.test(message);
}

function lastAssistantStopReason(messages: unknown): string | undefined {
  if (!Array.isArray(messages)) return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as { role?: string; stopReason?: string } | undefined;
    if (message?.role === "assistant") return message.stopReason;
  }
  return undefined;
}

export default function (pi: ExtensionAPI) {
  let inFlight = false;
  let backoffUntil = 0;
  let scheduledTimer: ReturnType<typeof setTimeout> | null = null;
  let lastRunEndedCleanly = false;

  const clearScheduled = () => {
    if (scheduledTimer !== null) {
      clearTimeout(scheduledTimer);
      scheduledTimer = null;
    }
  };

  const compactionEnabled = () => pi.getSettings().compaction?.enabled !== false;

  const currentTokens = (ctx: ExtensionContext): number | null =>
    ctx.getContextUsage()?.tokens ?? null;

  /**
   * Shared trigger check for `agent_settled`. Only a cleanly finished run
   * starts a compaction: after an error or an abort the user usually retries or
   * types next, and the next clean settle re-checks anyway.
   */
  const maybeSchedule = (ctx: ExtensionContext) => {
    if (inFlight || Date.now() < backoffUntil) return;
    if (!compactionEnabled()) return;
    if (!lastRunEndedCleanly) return;
    const { threshold } = resolveThreshold(ctx.model);
    if (threshold === null) return;
    const tokens = currentTokens(ctx);
    if (tokens === null || !exceedsThreshold(tokens, threshold)) return;
    // Right after a compaction there is nothing new to summarize; the next run
    // makes this branch non-compaction again and re-enables the check.
    const branch = ctx.sessionManager.getBranch() as readonly { type?: string }[];
    if (branch.length === 0 || branch[branch.length - 1]?.type === "compaction") return;

    clearScheduled();
    scheduledTimer = setTimeout(() => {
      scheduledTimer = null;
      if (inFlight || Date.now() < backoffUntil) return;
      if (!ctx.isIdle() || ctx.hasPendingMessages()) return;
      // The model may have been switched within the tick; decide again.
      const settledThreshold = resolveThreshold(ctx.model).threshold;
      if (settledThreshold === null) return;

      inFlight = true;
      ctx.compact({
        onComplete: () => {
          inFlight = false;
        },
        onError: (err) => {
          inFlight = false;
          const message = err?.message ?? String(err);
          if (message === "Compaction cancelled") return;
          backoffUntil =
            Date.now() + (isFutileCompactionError(message) ? FUTILE_BACKOFF_MS : ERROR_BACKOFF_MS);
          console.error(
            `[autocompact-threshold] auto-compaction failed (${tokens} tokens > ${settledThreshold}): ${message}`,
          );
          if (ctx.hasUI) {
            ctx.ui.notify(`Auto-compaction failed: ${message}`, "warning");
          }
        },
      });
    }, 0);
  };

  pi.on("session_start", () => {
    clearScheduled();
    inFlight = false;
    backoffUntil = 0;
    lastRunEndedCleanly = false;
  });

  pi.on("session_shutdown", () => {
    clearScheduled();
    inFlight = false;
  });

  pi.on("agent_start", () => {
    clearScheduled();
    lastRunEndedCleanly = false;
  });

  pi.on("agent_end", (event) => {
    const stopReason = lastAssistantStopReason(event.messages);
    lastRunEndedCleanly = stopReason === "stop" || stopReason === "length";
  });

  pi.on("agent_settled", (_event, ctx) => {
    maybeSchedule(ctx);
  });
}

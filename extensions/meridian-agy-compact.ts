/**
 * Auto-compact and safely chunk compaction summaries for meridian-agy models.
 *
 * Why this extension exists:
 * 1. Meridian's usage patch caps reported `cacheRead` at 180k so pi never clamps
 *    `max_tokens` on tool continuations (409 contract mismatch). That blinds
 *    pi's built-in threshold auto-compaction (`480k - 12k`), so this extension
 *    estimates Meridian's actual context budget on active (post-compaction)
 *    messages and triggers compaction after the run settles (`agent_settled`).
 * 2. Meridian enforces a hard single-step prompt cap (190 KB / 52k estimated
 *    tokens, with non-ASCII UTF-8 bytes weighted 4x heavier than ASCII). Pi's
 *    built-in `compact()` serializes all messages to summarize into one user
 *    message, which 400s whenever the summarized slice exceeds that cap.
 *    Intercepting `session_before_compact` chunks any size of history (manual
 *    `/compact`, proactive auto-compaction, or mid-run overflow recovery) into
 *    Meridian-safe slices and summarizes them iteratively.
 *
 * Copy to ~/.pi/agent/extensions/ and restart pi-web (or run /reload).
 */
import { randomUUID } from "node:crypto";
import type { Api, AssistantMessage, Message, Model, Usage } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
  FileOperations,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { convertToLlm } from "@earendil-works/pi-coding-agent";

const PROVIDER = "meridian-agy";

// Meridian context budget is 480k minus max_tokens (65,536) = ~414k usable.
// Trigger proactively after a completed run so a heavy next turn (~100-150k)
// stays comfortably inside the budget and resets Meridian's live/restored run.
export const TRIGGER_EFFECTIVE_TOKENS = 220_000;
export const TRIGGER_SENT_TOKENS = 150_000;

// Match meridian-agy-strip-images.ts request-time tool truncation when
// estimating what Meridian actually receives on normal turns.
const REQUEST_TOOL_TEXT_CAP = 6_000;
const REQUEST_TOOL_KEEP_HEAD = 1_500;
const REQUEST_TOOL_STUB_CHARS = 120;
const MAX_CURRENT_TURN_IMAGES = 4;
const IMAGE_TOKENS_MERIDIAN = 1_568;
const SYSTEM_AND_TOOLS_OVERHEAD_TOKENS = 12_000;
const JSON_FRAMING_MULTIPLIER = 1.12;

// Meridian hard single-step limits: 190,000 bytes and 52,000 estimated tokens.
// Leave 45 KB / 14k tokens headroom for Meridian's prompt preamble + system prompt.
export const MAX_CHUNK_JSON_BYTES = 145_000;
export const MAX_CHUNK_AG_TOKENS = 38_000;

// Bound individual serialized entries and prior summaries so no single entry
// dominates or starves chunk packing.
const SUMMARY_TOOL_RESULT_MAX_CHARS = 2_000;
const SUMMARY_TOOL_ARGS_MAX_CHARS = 1_500;
const SUMMARY_THINKING_MAX_CHARS = 1_200;
const SUMMARY_TEXT_MAX_CHARS = 16_000;
const MAX_PREV_SUMMARY_BYTES = 28_000;
const MAX_PREV_SUMMARY_TOKENS = 8_000;

const ERROR_BACKOFF_MS = 60_000;
const MAX_CHUNK_RETRIES = 2;

const SUMMARIZATION_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

const SUMMARIZATION_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

const UPDATE_SUMMARIZATION_PROMPT = `The messages above are NEW conversation messages to incorporate into the existing summary provided in <previous-summary> tags.

Update the existing structured summary with new information. RULES:
- PRESERVE all existing information from the previous summary
- ADD new progress, decisions, and context from the new messages
- UPDATE the Progress section: move items from "In Progress" to "Done" when completed
- UPDATE "Next Steps" based on what was accomplished
- PRESERVE exact file paths, function names, and error messages
- If something is no longer relevant, you may remove it

Use this EXACT format:

## Goal
[Preserve existing goals, add new ones if the task expanded]

## Constraints & Preferences
- [Preserve existing, add new ones discovered]

## Progress
### Done
- [x] [Include previously done items AND newly completed items]

### In Progress
- [ ] [Current work - update based on progress]

### Blocked
- [Current blockers - remove if resolved]

## Key Decisions
- **[Decision]**: [Brief rationale] (preserve all previous, add new)

## Next Steps
1. [Update based on current state]

## Critical Context
- [Preserve important context, add new if needed]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

const TURN_PREFIX_SUMMARIZATION_PROMPT = `The messages above are earlier context from an ongoing conversation. Later messages are stored separately and do not need to be reconstructed.

Create a concise checkpoint of the user's request and the progress shown above. This checkpoint will be placed before the later messages so the conversation can continue with the necessary context.

## Original Request
[What did the user ask for?]

## Progress So Far
- [Key decisions and work completed in these messages]

## Context Needed to Continue
- [Information from these messages needed to understand the later work]

Only summarize information explicitly present above. Do not infer or recreate later messages.`;

const UPDATE_TURN_PREFIX_SUMMARIZATION_PROMPT = `The messages above are ADDITIONAL earlier context from the same ongoing turn, continuing after the checkpoint in <previous-summary> tags. Later messages are stored separately and do not need to be reconstructed.

Update the checkpoint to preserve the original request and incorporate the additional progress and context:

## Original Request
[Preserve what the user asked for]

## Progress So Far
- [Preserve earlier progress and add key decisions/work from the new messages]

## Context Needed to Continue
- [Preserve important details and add new information needed for later work]

Only summarize information explicitly present above. Do not infer or recreate later messages.`;

/** Exact mirror of Meridian's antigravityTokens.ts `agTextTokenWeight`. */
export function agTextTokenWeight(text: string): number {
  const bytes = Buffer.byteLength(text, "utf8");
  let ascii = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) <= 127) ascii++;
  }
  return Math.max(bytes / 4, bytes - ascii * 0.75);
}

/** Exact mirror of Meridian's antigravityTokens.ts `estimateAgTextTokens`. */
export function estimateAgTextTokens(text: string): number {
  return Math.ceil(agTextTokenWeight(text));
}

function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.65);
  const tail = maxChars - head;
  const omitted = text.length - maxChars;
  return `${text.slice(0, head)}\n[... ${omitted} chars omitted ...]\n${text.slice(text.length - tail)}`;
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const texts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && (block as { type?: string }).type === "text") {
      const text = (block as { text?: string }).text;
      if (text) texts.push(text);
    }
  }
  return texts.join("\n");
}

export interface MeridianContextEstimate {
  sentTokens: number;
  recentOutputTokens: number;
  effectiveTokens: number;
}

/**
 * Estimate what Meridian actually counts toward its 480k context budget for the
 * active (post-compaction) conversation messages.
 */
export function estimateMessagesForMeridian(messages: readonly unknown[]): MeridianContextEstimate {
  const llmMessages = convertToLlm(messages as never);
  let lastUserIndex = -1;
  for (let i = 0; i < llmMessages.length; i++) {
    if (llmMessages[i].role === "user") lastUserIndex = i;
  }

  let messageTokens = 0;
  let currentTurnImages = 0;
  let recentOutputTokens = 0;

  for (let i = 0; i < llmMessages.length; i++) {
    const msg = llmMessages[i] as Message & {
      provider?: string;
      stopReason?: string;
      usage?: Usage;
    };

    if (msg.role === "assistant" && msg.provider === PROVIDER && msg.stopReason !== "error") {
      recentOutputTokens += msg.usage?.output ?? 0;
    }

    const content = msg.content;
    if (typeof content === "string") {
      messageTokens += estimateAgTextTokens(content);
      continue;
    }
    if (!Array.isArray(content)) continue;

    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const part = block as {
        type?: string;
        text?: string;
        thinking?: string;
        name?: string;
        arguments?: unknown;
      };
      if (part.type === "text" && part.text) {
        if (msg.role === "toolResult" && part.text.length > REQUEST_TOOL_TEXT_CAP) {
          messageTokens +=
            estimateAgTextTokens(part.text.slice(0, REQUEST_TOOL_KEEP_HEAD)) +
            Math.ceil(REQUEST_TOOL_STUB_CHARS / 4);
        } else {
          messageTokens += estimateAgTextTokens(part.text);
        }
      } else if (part.type === "toolCall") {
        const serialized = JSON.stringify({ name: part.name ?? "", input: part.arguments ?? {} });
        messageTokens += estimateAgTextTokens(serialized);
      } else if (part.type === "image") {
        if (i > lastUserIndex && currentTurnImages < MAX_CURRENT_TURN_IMAGES) {
          currentTurnImages++;
          messageTokens += IMAGE_TOKENS_MERIDIAN;
        } else {
          messageTokens += 45;
        }
      } else if (part.type === "thinking" && part.thinking) {
        // Only non-empty thinking blocks from foreign providers may be converted to text.
        if (msg.provider !== PROVIDER) {
          messageTokens += estimateAgTextTokens(part.thinking);
        }
      }
    }
  }

  const sentTokens =
    messageTokens > 0
      ? Math.ceil(messageTokens * JSON_FRAMING_MULTIPLIER) + SYSTEM_AND_TOOLS_OVERHEAD_TOKENS
      : 0;
  return {
    sentTokens,
    recentOutputTokens,
    effectiveTokens: sentTokens + recentOutputTokens,
  };
}

/**
 * Serialize one LLM message into concise summary-friendly text blocks with
 * bounded tool results / tool arguments so large dumps do not explode chunk counts.
 */
export function serializeMessageForSummary(msg: Message): string[] {
  const parts: string[] = [];
  if (msg.role === "user") {
    const text = extractText(msg.content);
    if (text) parts.push(`[User]: ${truncateMiddle(text, SUMMARY_TEXT_MAX_CHARS)}`);
  } else if (msg.role === "assistant") {
    const thinkingParts: string[] = [];
    const textParts: string[] = [];
    const toolCalls: string[] = [];
    for (const block of msg.content) {
      if (block.type === "thinking" && block.thinking) {
        thinkingParts.push(truncateMiddle(block.thinking, SUMMARY_THINKING_MAX_CHARS));
      } else if (block.type === "text" && block.text) {
        textParts.push(truncateMiddle(block.text, SUMMARY_TEXT_MAX_CHARS));
      } else if (block.type === "toolCall") {
        const rawArgs = Object.entries(block.arguments ?? {})
          .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
          .join(", ");
        toolCalls.push(`${block.name}(${truncateMiddle(rawArgs, SUMMARY_TOOL_ARGS_MAX_CHARS)})`);
      }
    }
    if (thinkingParts.length > 0) {
      parts.push(`[Assistant thinking]: ${truncateMiddle(thinkingParts.join("\n"), SUMMARY_THINKING_MAX_CHARS)}`);
    }
    if (textParts.length > 0) {
      parts.push(`[Assistant]: ${truncateMiddle(textParts.join("\n"), SUMMARY_TEXT_MAX_CHARS)}`);
    }
    if (toolCalls.length > 0) {
      parts.push(`[Assistant tool calls]: ${toolCalls.join("; ")}`);
    }
  } else if (msg.role === "toolResult") {
    const text = extractText(msg.content);
    if (text) {
      parts.push(`[Tool result]: ${truncateMiddle(text, SUMMARY_TOOL_RESULT_MAX_CHARS)}`);
    }
  }
  return parts;
}

export function fitsMeridianPromptBudget(
  promptText: string,
  maxJsonBytes = MAX_CHUNK_JSON_BYTES,
  maxAgTokens = MAX_CHUNK_AG_TOKENS,
): boolean {
  const encoded = JSON.stringify(promptText);
  return (
    Buffer.byteLength(encoded, "utf8") <= maxJsonBytes &&
    estimateAgTextTokens(encoded) <= maxAgTokens
  );
}

function capPreviousSummary(summary: string): string {
  const bytes = Buffer.byteLength(summary, "utf8");
  const tokens = estimateAgTextTokens(summary);
  if (bytes <= MAX_PREV_SUMMARY_BYTES && tokens <= MAX_PREV_SUMMARY_TOKENS) {
    return summary;
  }
  // Binary search a safe character cap while preserving head + tail.
  let lo = 200;
  let hi = summary.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = truncateMiddle(summary, mid);
    if (
      Buffer.byteLength(candidate, "utf8") <= MAX_PREV_SUMMARY_BYTES &&
      estimateAgTextTokens(candidate) <= MAX_PREV_SUMMARY_TOKENS
    ) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return truncateMiddle(summary, lo);
}

function splitToFit(text: string, fits: (chunk: string) => boolean): [string, string] {
  let lo = 1;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(text.slice(0, mid))) lo = mid;
    else hi = mid - 1;
  }
  // Prefer breaking on a newline near the split point so lines stay readable.
  let cut = lo;
  const nl = text.lastIndexOf("\n", cut);
  if (nl > Math.floor(cut * 0.7)) cut = nl + 1;
  if (cut < 1) cut = 1;
  return [text.slice(0, cut), text.slice(cut)];
}

/**
 * Consume the next Meridian-safe conversation chunk from `queue` (mutating
 * `queue` in place by shifting consumed items). Always makes strict progress.
 */
export function takeNextSummaryChunk(
  queue: string[],
  buildPrompt: (conversationText: string) => string,
  maxJsonBytes = MAX_CHUNK_JSON_BYTES,
  maxAgTokens = MAX_CHUNK_AG_TOKENS,
): string | null {
  if (queue.length === 0) return null;
  const fits = (conversationText: string) =>
    fitsMeridianPromptBudget(buildPrompt(conversationText), maxJsonBytes, maxAgTokens);

  const selected: string[] = [];
  let joined = "";

  while (queue.length > 0) {
    const next = queue[0];
    const candidate = selected.length > 0 ? `${joined}\n\n${next}` : next;
    if (fits(candidate)) {
      selected.push(queue.shift()!);
      joined = candidate;
      continue;
    }
    if (selected.length > 0) {
      break;
    }
    // Single item exceeds remaining budget: split it cleanly and keep remainder.
    const [head, rest] = splitToFit(next, fits);
    if (rest.length > 0) {
      queue[0] = rest;
    } else {
      queue.shift();
    }
    return head;
  }

  return joined;
}

export function computeFileLists(fileOps: FileOperations): {
  readFiles: string[];
  modifiedFiles: string[];
} {
  const modified = new Set([...fileOps.edited, ...fileOps.written]);
  const readFiles = [...fileOps.read].filter((f) => !modified.has(f)).sort();
  const modifiedFiles = [...modified].sort();
  return { readFiles, modifiedFiles };
}

export function formatFileOperations(readFiles: string[], modifiedFiles: string[]): string {
  const sections: string[] = [];
  if (readFiles.length > 0) {
    sections.push(`<read-files>\n${readFiles.join("\n")}\n</read-files>`);
  }
  if (modifiedFiles.length > 0) {
    sections.push(`<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`);
  }
  return sections.length > 0 ? `\n\n${sections.join("\n\n")}` : "";
}

function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function addUsage(target: Usage, delta: Usage | undefined): Usage {
  if (!delta) return target;
  return {
    input: target.input + (delta.input ?? 0),
    output: target.output + (delta.output ?? 0),
    cacheRead: target.cacheRead + (delta.cacheRead ?? 0),
    cacheWrite: target.cacheWrite + (delta.cacheWrite ?? 0),
    totalTokens: target.totalTokens + (delta.totalTokens ?? 0),
    cost: {
      input: target.cost.input + (delta.cost?.input ?? 0),
      output: target.cost.output + (delta.cost?.output ?? 0),
      cacheRead: target.cost.cacheRead + (delta.cost?.cacheRead ?? 0),
      cacheWrite: target.cost.cacheWrite + (delta.cost?.cacheWrite ?? 0),
      total: target.cost.total + (delta.cost?.total ?? 0),
    },
  };
}

function isRetryableSummaryError(message: string): boolean {
  if (/\b400\b|invalid_request_error|prompt is too long|cancel|abort/i.test(message)) {
    return false;
  }
  return /\b(429|500|502|503|504)\b|timeout|timed out|terminated|ECONNRESET|socket|fetch failed/i.test(
    message,
  );
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("Compaction cancelled"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Compaction cancelled"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function callMeridianSummary(
  ctx: ExtensionContext,
  model: Model<Api>,
  promptText: string,
  maxTokens: number,
  signal: AbortSignal,
): Promise<{ text: string; usage: Usage }> {
  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= MAX_CHUNK_RETRIES; attempt++) {
    if (signal.aborted) throw new Error("Compaction cancelled");
    if (attempt > 0) {
      await sleepAbortable(1500 * attempt, signal);
    }

    const compat = (model as { compat?: { forceAdaptiveThinking?: boolean } }).compat;
    const options: Record<string, unknown> = {
      maxTokens,
      signal,
      cacheRetention: "none",
      sessionId: randomUUID(),
    };
    if (model.reasoning && compat?.forceAdaptiveThinking === true) {
      options.reasoning = "low";
    }

    const stream = ctx.modelRegistry.streamSimple(
      model,
      {
        systemPrompt: SUMMARIZATION_SYSTEM_PROMPT,
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: promptText }],
            timestamp: Date.now(),
          },
        ],
      },
      options as never,
    );

    const response = (await stream.result()) as AssistantMessage;

    if (signal.aborted || response.stopReason === "aborted") {
      throw new Error("Compaction cancelled");
    }
    if (response.stopReason === "error") {
      const msg = response.errorMessage || "Unknown summarization error";
      lastError = new Error(msg);
      if (attempt < MAX_CHUNK_RETRIES && isRetryableSummaryError(msg)) continue;
      throw lastError;
    }
    if (response.stopReason === "length") {
      throw new Error("Summarization hit the token cap and the summary is incomplete");
    }
    if (response.content.some((block) => block.type === "toolCall")) {
      throw new Error("Summarization attempted to call a tool");
    }

    const text = response.content
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .map((block) => block.text)
      .join("\n")
      .trim();

    if (!text) {
      lastError = new Error("Summarization returned empty text");
      if (attempt < MAX_CHUNK_RETRIES) continue;
      throw lastError;
    }

    return { text, usage: response.usage };
  }

  throw lastError ?? new Error("Summarization failed");
}

function buildHistoryPrompt(
  conversationText: string,
  previousSummary: string | undefined,
  customInstructions: string | undefined,
): string {
  let instructions = previousSummary ? UPDATE_SUMMARIZATION_PROMPT : SUMMARIZATION_PROMPT;
  if (customInstructions) {
    instructions = `${instructions}\n\nAdditional focus: ${customInstructions}`;
  }
  let prompt = `<conversation>\n${conversationText}\n</conversation>\n\n`;
  if (previousSummary) {
    prompt += `<previous-summary>\n${capPreviousSummary(previousSummary)}\n</previous-summary>\n\n`;
  }
  prompt += instructions;
  return prompt;
}

function buildTurnPrefixPrompt(
  conversationText: string,
  previousTurnSummary: string | undefined,
): string {
  let prompt = `<conversation>\n${conversationText}\n</conversation>\n\n`;
  if (previousTurnSummary) {
    prompt += `<previous-summary>\n${capPreviousSummary(previousTurnSummary)}\n</previous-summary>\n\n`;
    prompt += UPDATE_TURN_PREFIX_SUMMARIZATION_PROMPT;
  } else {
    prompt += TURN_PREFIX_SUMMARIZATION_PROMPT;
  }
  return prompt;
}

async function summarizeMessagesInChunks(
  ctx: ExtensionContext,
  model: Model<Api>,
  messages: readonly unknown[],
  maxTokens: number,
  signal: AbortSignal,
  mode: "history" | "turn-prefix",
  initialSummary: string | undefined,
  customInstructions: string | undefined,
  onChunk?: (chunkIndex: number) => void,
): Promise<{ text: string; usage: Usage }> {
  const llmMessages = convertToLlm(messages as never);
  const queue = llmMessages.flatMap(serializeMessageForSummary);
  if (queue.length === 0) {
    return { text: initialSummary ?? "No prior history.", usage: emptyUsage() };
  }

  let runningSummary = initialSummary;
  let totalUsage = emptyUsage();
  let chunkIndex = 0;

  while (queue.length > 0) {
    if (signal.aborted) throw new Error("Compaction cancelled");
    const buildPrompt = (conversationText: string) =>
      mode === "history"
        ? buildHistoryPrompt(conversationText, runningSummary, customInstructions)
        : buildTurnPrefixPrompt(conversationText, runningSummary);

    const chunk = takeNextSummaryChunk(queue, buildPrompt);
    if (!chunk) break;

    chunkIndex++;
    onChunk?.(chunkIndex);

    const promptText = buildPrompt(chunk);
    const result = await callMeridianSummary(ctx, model, promptText, maxTokens, signal);
    runningSummary = result.text;
    totalUsage = addUsage(totalUsage, result.usage);
  }

  return { text: runningSummary ?? "", usage: totalUsage };
}

function formatK(tokens: number): string {
  return `${Math.round(tokens / 1000)}k`;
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

  const updateStatus = (ctx: ExtensionContext, override?: string) => {
    if (!ctx.ui?.setStatus) return;
    if (ctx.model?.provider !== PROVIDER) {
      ctx.ui.setStatus("meridian-ctx", undefined);
      return;
    }
    if (override !== undefined) {
      ctx.ui.setStatus("meridian-ctx", override);
      return;
    }
    const { messages } = ctx.sessionManager.buildSessionContext();
    const est = estimateMessagesForMeridian(messages);
    if (est.effectiveTokens === 0) {
      ctx.ui.setStatus("meridian-ctx", undefined);
      return;
    }
    const over =
      est.effectiveTokens >= TRIGGER_EFFECTIVE_TOKENS || est.sentTokens >= TRIGGER_SENT_TOKENS;
    const suffix = over ? " (compact soon)" : "";
    ctx.ui.setStatus(
      "meridian-ctx",
      `agy ~${formatK(est.effectiveTokens)}/${formatK(TRIGGER_EFFECTIVE_TOKENS)}${suffix}`,
    );
  };

  pi.on("session_start", (_event, ctx) => {
    clearScheduled();
    inFlight = false;
    backoffUntil = 0;
    lastRunEndedCleanly = false;
    updateStatus(ctx);
  });

  pi.on("session_shutdown", () => {
    clearScheduled();
    inFlight = false;
  });

  pi.on("model_select", (_event, ctx) => {
    updateStatus(ctx);
  });

  pi.on("agent_start", () => {
    clearScheduled();
    lastRunEndedCleanly = false;
  });

  pi.on("turn_end", (_event, ctx) => {
    updateStatus(ctx);
  });

  pi.on("agent_end", (event) => {
    const messages = event.messages as readonly { role?: string; stopReason?: string }[];
    let lastAssistant: { stopReason?: string } | undefined;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === "assistant") {
        lastAssistant = messages[i];
        break;
      }
    }
    lastRunEndedCleanly =
      lastAssistant?.stopReason === "stop" || lastAssistant?.stopReason === "length";
  });

  pi.on("session_compact", (_event, ctx) => {
    updateStatus(ctx);
  });

  // Intercept all compactions (manual /compact, proactive auto-compact, and
  // overflow recovery) on meridian-agy so summaries are always chunked under
  // Meridian's 190 KB / 52k-token single-message ceiling.
  pi.on("session_before_compact", async (event, ctx) => {
    if (ctx.model?.provider !== PROVIDER) return;
    const model = ctx.model;
    const { preparation, customInstructions, signal } = event;
    const {
      firstKeptEntryId,
      messagesToSummarize,
      turnPrefixMessages,
      isSplitTurn,
      tokensBefore,
      previousSummary,
      fileOps,
      settings,
    } = preparation;

    if (messagesToSummarize.length === 0 && turnPrefixMessages.length === 0) {
      return;
    }

    const activeEst = estimateMessagesForMeridian(ctx.sessionManager.buildSessionContext().messages);
    const reserveTokens = settings?.reserveTokens ?? 12_000;
    const modelMaxTokens = model.maxTokens > 0 ? model.maxTokens : 65_536;
    const historyMaxTokens = Math.max(2_048, Math.min(Math.floor(0.8 * reserveTokens), modelMaxTokens));
    const prefixMaxTokens = Math.max(2_048, Math.min(Math.floor(0.5 * reserveTokens), modelMaxTokens));

    try {
      let summary: string;
      let totalUsage = emptyUsage();

      if (isSplitTurn && turnPrefixMessages.length > 0) {
        let historyText = previousSummary ?? "No prior history.";
        if (messagesToSummarize.length > 0) {
          const historyResult = await summarizeMessagesInChunks(
            ctx,
            model,
            messagesToSummarize,
            historyMaxTokens,
            signal,
            "history",
            previousSummary,
            customInstructions,
            (n) => updateStatus(ctx, `agy compacting chunk ${n}…`),
          );
          historyText = historyResult.text;
          totalUsage = addUsage(totalUsage, historyResult.usage);
        }

        const prefixResult = await summarizeMessagesInChunks(
          ctx,
          model,
          turnPrefixMessages,
          prefixMaxTokens,
          signal,
          "turn-prefix",
          undefined,
          undefined,
          (n) => updateStatus(ctx, `agy compacting turn prefix ${n}…`),
        );
        totalUsage = addUsage(totalUsage, prefixResult.usage);
        summary = `${historyText}\n\n---\n\n**Turn Context (split turn):**\n\n${prefixResult.text}`;
      } else {
        const result = await summarizeMessagesInChunks(
          ctx,
          model,
          messagesToSummarize,
          historyMaxTokens,
          signal,
          "history",
          previousSummary,
          customInstructions,
          (n) => updateStatus(ctx, `agy compacting chunk ${n}…`),
        );
        summary = result.text;
        totalUsage = addUsage(totalUsage, result.usage);
      }

      const { readFiles, modifiedFiles } = computeFileLists(fileOps);
      summary += formatFileOperations(readFiles, modifiedFiles);
      updateStatus(ctx);

      return {
        compaction: {
          summary,
          firstKeptEntryId,
          tokensBefore: Math.max(tokensBefore, activeEst.effectiveTokens),
          usage: totalUsage,
          details: { readFiles, modifiedFiles },
        },
      };
    } catch (error) {
      updateStatus(ctx);
      const message = error instanceof Error ? error.message : String(error);
      if (signal.aborted || message === "Compaction cancelled") {
        return { cancel: true };
      }
      console.error("[meridian-agy-compact] chunked compaction failed:", message);
      if (ctx.hasUI) {
        ctx.ui.notify(`Meridian compaction failed: ${message}`, "error");
      }
      // Do not fall back to default 1-shot compaction on Meridian: it would
      // resend the entire history as one message and fail with a misleading 400.
      return { cancel: true };
    }
  });

  // Proactive auto-compaction: fires on `agent_settled` (not `agent_end`, where
  // `ctx.isIdle()` is still false!) after the run and any automatic recovery
  // have completely settled. Defer one tick so `agent_settled` reaches UI
  // clients (pi-web) before `compaction_start` begins.
  pi.on("agent_settled", (_event, ctx) => {
    updateStatus(ctx);
    if (ctx.model?.provider !== PROVIDER) return;
    if (!lastRunEndedCleanly) return;
    if (inFlight || Date.now() < backoffUntil) return;

    const branch = ctx.sessionManager.getBranch() as readonly SessionEntry[];
    if (branch.length === 0 || branch[branch.length - 1]?.type === "compaction") return;

    const { messages } = ctx.sessionManager.buildSessionContext();
    const est = estimateMessagesForMeridian(messages);
    if (est.effectiveTokens < TRIGGER_EFFECTIVE_TOKENS && est.sentTokens < TRIGGER_SENT_TOKENS) {
      return;
    }

    clearScheduled();
    scheduledTimer = setTimeout(() => {
      scheduledTimer = null;
      if (ctx.model?.provider !== PROVIDER) return;
      if (inFlight || !ctx.isIdle() || ctx.hasPendingMessages()) return;
      if (Date.now() < backoffUntil) return;

      inFlight = true;
      ctx.compact({
        onComplete: () => {
          inFlight = false;
          updateStatus(ctx);
        },
        onError: (err) => {
          inFlight = false;
          backoffUntil = Date.now() + ERROR_BACKOFF_MS;
          updateStatus(ctx);
          if (err.message !== "Compaction cancelled") {
            console.error("[meridian-agy-compact] auto-compaction failed:", err.message);
            if (ctx.hasUI) {
              ctx.ui.notify(`Meridian auto-compaction failed: ${err.message}`, "warning");
            }
          }
        },
      });
    }, 0);
  });
}

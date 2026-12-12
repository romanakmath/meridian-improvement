/**
 * Keep Meridian requests under its 8 MiB body cap and 180 KB step cap.
 *
 * Pi embeds every `read` of a PNG into the session and resends that base64 on
 * every later turn. A prompt telling the model not to re-read pages does not
 * touch that path: the bytes are already in history. This hook rewrites only
 * the outgoing request. The files stay on disk; the model can re-read one
 * when a turn actually needs the pixels.
 *
 * Within a turn the rewrite must be STABLE: Meridian binds a pending tool
 * continuation to the exact history it already delivered (historyKey) and to
 * its execution contract (max_tokens etc.). Changing either between the
 * request that issued the tool calls and the continuation is a 409. So an
 * image's fate is decided once, when it first appears in the turn, and never
 * changes afterwards; the admitted set resets when the next turn starts.
 *
 * Copy to ~/.pi/agent/extensions/ and restart pi-web. A process that already
 * has the session in memory will keep sending the old payload until restart.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MAX_CURRENT_TURN_IMAGES = 4;
const TOOL_TEXT_CAP = 6000;
// Meridian's usage patch caps what a *running* process reports. A reply
// already stored with a summed cacheRead (seen: 500568) still makes pi
// clamp max_tokens to 1, then the tool continuation unclamps it and
// Meridian 409s. Keep the stored figure under the clamp line.
const CACHE_READ_CAP = 180_000;

type Block = { type?: string; text?: string; data?: string };
type Msg = { role?: string; toolCallId?: string; content?: unknown };

function imageStub(block: Block): Block {
  const kb = Math.max(1, Math.round((((block.data?.length ?? 0) * 3) / 4) / 1024));
  return {
    type: "text",
    text: `[Image omitted from resent history (${kb} KB). File still on disk. Re-read only if this turn must visually check it, then write the finding as text (page, issue, fix).]`,
  };
}

export default function (pi: ExtensionAPI) {
  pi.on("message_end", (event) => {
    const message = event.message;
    if (message.role !== "assistant" || message.provider !== "meridian-agy") return;
    const usage = message.usage;
    if (!usage || (usage.cacheRead ?? 0) <= CACHE_READ_CAP) return;
    const cacheRead = CACHE_READ_CAP;
    return {
      message: {
        ...message,
        usage: {
          ...usage,
          cacheRead,
          totalTokens: (usage.input ?? 0) + (usage.output ?? 0) + cacheRead + (usage.cacheWrite ?? 0),
        },
      },
    };
  });

  // Images admitted this run, keyed by toolCallId:blockIndex. Decided once per
  // agent run (not per tool step) so pending tool continuations keep an
  // identical historyKey even across tool loops or steering messages.
  let admitted = new Set<string>();

  pi.on("session_start", () => {
    admitted = new Set();
  });

  pi.on("agent_start", () => {
    admitted = new Set();
  });

  pi.on("context", (event, ctx) => {
    const src = event.messages as Msg[];
    const meridian = ctx.model?.provider === "meridian-agy";
    let lastUser = -1;
    for (let i = 0; i < src.length; i++) {
      if (src[i].role === "user") lastUser = i;
    }

    // Decide the fate of every current-turn image BEFORE rewriting anything,
    // in message order, so admission is deterministic and stable.
    const keep = new Set<string>(admitted);
    const startIdx = lastUser >= 0 ? lastUser : 0;
    for (let i = startIdx; i < src.length; i++) {
      const message = src[i];
      if (!Array.isArray(message.content)) continue;
      message.content.forEach((block: Block, j: number) => {
        if (block?.type !== "image") return;
        const key = `${message.toolCallId ?? `msg${i}`}:${j}`;
        if (admitted.has(key)) {
          keep.add(key);
          return;
        }
        if (admitted.size < MAX_CURRENT_TURN_IMAGES) {
          admitted.add(key);
          keep.add(key);
        }
      });
    }

    let changed = false;
    const messages = src.map((message, i) => {
      if (!Array.isArray(message.content)) return message;
      let next: Block[] | null = null;
      const content = message.content as Block[];
      content.forEach((block, j) => {
        const key = `${message.toolCallId ?? `msg${i}`}:${j}`;
        const dropImage = block?.type === "image" && !keep.has(key);
        const truncate =
          meridian &&
          message.role === "toolResult" &&
          block?.type === "text" &&
          (block.text?.length ?? 0) > TOOL_TEXT_CAP;
        if (!dropImage && !truncate) return;
        next ??= content.slice();
        if (dropImage) {
          next[j] = imageStub(block);
        } else if (block.text) {
          next[j] = {
            type: "text",
            text:
              block.text.slice(0, 1500) +
              `\n[truncated ${block.text.length} chars in the resent request; re-read the file if you need the rest.]`,
          };
        }
        changed = true;
      });
      return next ? { ...message, content: next } : message;
    });

    if (!changed) return;
    return { messages };
  });
}

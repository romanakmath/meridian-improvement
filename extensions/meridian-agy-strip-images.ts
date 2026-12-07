/**
 * Keep Meridian requests under its 8 MiB body cap and 180 KB step cap.
 *
 * Pi embeds every `read` of a PNG into the session and resends that base64 on
 * every later turn. A prompt telling the model not to re-read pages does not
 * touch that path: the bytes are already in history. This hook rewrites only
 * the outgoing request. The files stay on disk; the model can re-read one
 * when a turn actually needs the pixels.
 *
 * Copy to ~/.pi/agent/extensions/ and restart pi-web. A process that already
 * has the session in memory will keep sending the old payload until restart.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MAX_CURRENT_TURN_IMAGES = 4;
const TOOL_TEXT_CAP = 6000;

type Block = { type?: string; text?: string; data?: string };
type Msg = { role?: string; content?: unknown };

function imageStub(block: Block): Block {
  const kb = Math.max(1, Math.round((((block.data?.length ?? 0) * 3) / 4) / 1024));
  return {
    type: "text",
    text: `[Image omitted from resent history (${kb} KB). File still on disk. Re-read only if this turn must visually check it, then write the finding as text (page, issue, fix).]`,
  };
}

export default function (pi: ExtensionAPI) {
  pi.on("context", (event, ctx) => {
    const src = event.messages as Msg[];
    const meridian = ctx.model?.provider === "meridian-agy";
    let lastUser = -1;
    for (let i = 0; i < src.length; i++) {
      if (src[i].role === "user") lastUser = i;
    }

    const currentImages: string[] = [];
    src.forEach((message, i) => {
      if (i <= lastUser || !Array.isArray(message.content)) return;
      message.content.forEach((block: Block, j: number) => {
        if (block?.type === "image") currentImages.push(`${i}:${j}`);
      });
    });
    const keep = new Set(currentImages.slice(-MAX_CURRENT_TURN_IMAGES));

    let changed = false;
    const messages = src.map((message, i) => {
      if (!Array.isArray(message.content)) return message;
      let next: Block[] | null = null;
      const content = message.content as Block[];
      content.forEach((block, j) => {
        const dropImage = block?.type === "image" && !keep.has(`${i}:${j}`);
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

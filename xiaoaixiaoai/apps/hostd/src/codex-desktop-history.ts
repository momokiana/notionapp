import { createHash } from "node:crypto";
import type { RuntimeSessionMessage } from "@xiaoaixiaoai/protocol";
import { desktopTail, type PublicRow } from "./codex-desktop-transcript.ts";
import { RuntimeError } from "./runtime-errors.ts";

export const historyChanged = () => new RuntimeError("not_found", "原会话记录已变化，请重新打开。");

/** A page cursor is valid only in this verified file and at this exact
 * position. It is not a byte offset, permission, or original-window anchor. */
export function historyPage(
  history: readonly PublicRow[], current: RuntimeSessionMessage[], scope: string,
  limit: number, before: string | undefined, read: (position: PublicRow) => string,
) {
  const cursor = (index: number) => {
    const row = history[index]!;
    const fingerprint = createHash("sha256").update(JSON.stringify([scope, row.id, row.offset, row.digest])).digest("hex");
    return "page." + index + "." + fingerprint;
  };
  let end = history.length;
  if (before !== undefined) {
    const token = typeof before === "string" && before.length < 96 && /^page\.(\d+)\.[a-f0-9]{64}$/.exec(before);
    if (!token) throw historyChanged();
    end = Number(token[1]);
    if (!Number.isSafeInteger(end) || end < 1 || end >= history.length || cursor(end) !== before) throw historyChanged();
  }
  // Public positions, never private file offsets. An older page loaded
  // after the live stream must sort before it, also after a host restart.
  const start = Math.max(0, end - limit);
  const rows = history.slice(start, end);
  const positions = new Map(rows.map((row, i) => [row.id, String(start + i + 1)]));
  // Context rows may precede the contiguous tail. Repeat the same input
  // ids on adjoining pages so merging by id preserves chronological order.
  for (let i = 0; i < 2; i++) {
    const index = rows[0]?.priorInput;
    if (index === undefined) break;
    positions.set(history[index]!.id, String(index + 1));
    rows.unshift(history[index]!);
  }
  let messages: RuntimeSessionMessage[];
  if (before === undefined) {
    messages = desktopTail(current, limit);
  } else {
    const selected = desktopTail(rows, limit);
    messages = [];
    let bytes = 0;
    for (let i = selected.length - 1; i >= 0; i--) {
      const ref = selected[i]!;
      // The index can include huge public rows with inline attachments.
      // Bound disk work independently of the sanitized wire payload.
      bytes += ref.length;
      if (bytes > 16 * 1024 * 1024) break;
      const { id, role, turnId, ts, phase, partial, truncated } = ref;
      messages.unshift({ id, role, turnId, ts, phase, partial, truncated, text: read(ref).slice(0, 64_000) });
    }
    if (!messages.length) throw historyChanged();
  }

  // Bound the final frame including escaped text and return a cursor to
  // the first contiguous row, even if an older input was kept as context.
  let bytes = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    bytes += Buffer.byteLength(JSON.stringify(messages[i]));
    if (bytes > 900 * 1024) { messages = messages.slice(i + 1); break; }
  }
  for (let i = messages.length - 1; i >= 0 && history[end - 1]?.id === messages[i]!.id; i--) end--;
  return { messages, positions, nextBefore: end > 0 && end < history.length ? cursor(end) : null };
}

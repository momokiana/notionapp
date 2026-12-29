import { row } from "./runtime-input.ts";

type Row = Record<string, unknown>;

/** Inspect the envelope only. The large-row scanner may have replaced content
 * with a placeholder. Only candidates are decoded again from original bytes. */
export function commentaryEnvelope(event: Row) {
  const p = row(event.payload);
  if (!p) return;
  if (event.type === "response_item" && p.type === "message" && p.role === "assistant" &&
      p.phase === "commentary") return { source: "response_item", message: p };
  if (event.type !== "event_msg") return;
  if (p.type === "agent_message" && p.phase === "commentary") return { source: "agent_message", message: p };
  const item = row(p.item);
  if (p.type === "item_completed" && item?.type === "AgentMessage" && item.phase === "commentary")
    return { source: "item_completed", message: item };
}

/** No deltas, history embedded in compaction, reasoning, tool recipients or
 * unphased assistant messages. An unscoped response item inherits only the
 * active turn of the verified file, never a neighbouring or completed turn. */
export function publicCommentary(event: Row, thread: string, turn: string) {
  const envelope = commentaryEnvelope(event);
  if (!envelope) return;
  const { source, message } = envelope;
  const p = row(event.payload)!;
  if (source === "item_completed" && (p.thread_id !== thread || p.turn_id !== turn)) return;
  for (const scope of [event, p, message]) {
    if ((scope.thread_id !== undefined && scope.thread_id !== thread) ||
        (scope.turn_id !== undefined && scope.turn_id !== turn) ||
        (scope.recipient != null && scope.recipient !== "all") ||
        (scope.channel != null && scope.channel !== "commentary") ||
        (scope.status != null && scope.status !== "completed")) return;
  }
  if (source === "agent_message") {
    if (typeof message.message === "string" && message.message.trim()) return { source, text: message.message };
    return;
  }
  if (!Array.isArray(message.content)) return;
  const parts: string[] = [];
  for (const entry of message.content) {
    const part = row(entry);
    if (!part || typeof part.text !== "string") return;
    if (source === "response_item" ? part.type !== "output_text" : part.type !== "Text" && part.type !== "text") return;
    parts.push(part.text);
  }
  const text = parts.join("");
  if (text.trim()) return { source, text };
}

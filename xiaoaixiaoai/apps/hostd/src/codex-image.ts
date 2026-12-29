import { basename } from "node:path";
import { IMAGE_ARTIFACT_MAX_BYTES } from "@xiaoaixiaoai/protocol";
import { row } from "./runtime-input.ts";

/** A pointer to one completed output, not to the input images, prompt,
 * thumbnail, arbitrary extension text or an image opened for review. */
export type Generation = { id: string; turn: string; ts: number; offset: number; length: number };
export const IMAGE_ONLY = "（图片）";
export const IMAGE_INTERRUPTED = "（本轮中断，以下图片已生成）";

export function completedImage(event: unknown, thread: string, turn: string) {
  const envelope = row(event);
  const p = row(envelope?.payload);
  if (envelope?.type !== "event_msg" || p?.type !== "item_completed" ||
      p.thread_id !== thread || p.turn_id !== turn) return;
  const item = row(p.item);
  if (!item || !(item.type === "ImageGeneration" ||
        (item.type === "Extension" && item.kind === "image_gen.generation")) ||
      item.status !== "completed" || item.failure != null ||
      typeof item.id !== "string" || !/^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,127}$/.test(item.id)) return;
  for (const scope of [envelope, p, item]) {
    if ((scope.thread_id !== undefined && scope.thread_id !== thread) ||
        (scope.turn_id !== undefined && scope.turn_id !== turn) ||
        (scope.recipient != null && scope.recipient !== "all")) return;
  }
  const path = item.savedPath ?? item.saved_path;
  if (typeof path !== "string" && typeof item.result !== "string") return;
  return { id: item.id, path: typeof path === "string" ? path : undefined, result: item.result };
}

/** Prefer the actual output over a file which may since have been moved.
 * Never forward the rest of the tool payload, even to a trusted relay. */
export function readGeneration(event: unknown, thread: string, ref: Generation) {
  const item = completedImage(event, thread, ref.turn);
  if (!item || item.id !== ref.id || Date.parse(String(row(event)?.timestamp)) !== ref.ts) return;
  const name = item.path ? basename(item.path) : undefined;
  const saved = name && /^[a-zA-Z0-9_-]+\.(?:png|gif|jpe?g|webp)$/i.test(name) &&
    name.slice(0, name.lastIndexOf(".")) === item.id ? name : undefined;
  if (typeof item.result === "string" && item.result.length) {
    if (item.result.length > Math.ceil(IMAGE_ARTIFACT_MAX_BYTES / 3) * 4) return;
    const bytes = Buffer.from(item.result, "base64");
    if (bytes.toString("base64") !== item.result) return;
    return { name: saved, data: bytes, id: item.id };
  }
  if (saved) return { name: saved, path: item.path, id: item.id };
}

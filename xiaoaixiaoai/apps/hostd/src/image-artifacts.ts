import { join, resolve } from "node:path";
import { MEDIA_LIMITS, type ImageArtifact, type RuntimeSessionMessage, type RpcResult } from "@xiaoaixiaoai/protocol";
import type { Generation, readGeneration } from "./codex-image.ts";
import { image, OutputFiles, outputPaths, type Output } from "./output-files.ts";
import { isInsideRoot } from "./media.ts";
import { RuntimeError } from "./runtime-errors.ts";

export interface DesktopImages {
  /** Private to the runtime adapter. Never a protocol field. */
  base: string;
  thread: string;
  generations: ReadonlyMap<string, readonly Generation[]>;
  read: (ref: Generation) => ReturnType<typeof readGeneration>;
}

type Message = Pick<RuntimeSessionMessage, "role" | "id" | "partial" | "truncated" | "phase" | "text">;
const missing = () => new RuntimeError("not_found", "原会话的图片已变化或不可用，请刷新后查看。");

/** One source resolver for listing and retrieving. Only the current event
 * can introduce files; the binary endpoint never accepts an arbitrary path. */
export class ImageArtifacts {
  private roots: readonly string[];
  private files = new OutputFiles();
  private native = new WeakMap<Generation, ImageArtifact>();

  constructor(roots: readonly string[]) {
    this.roots = roots.map(r => resolve(r));
  }

  async annotate(messages: RuntimeSessionMessage[], context?: DesktopImages) {
    const seen = new Set<string>();
    const ambiguous = new Set<string>();
    for (const m of messages) {
      if (seen.has(m.id)) ambiguous.add(m.id);
      seen.add(m.id);
    }
    for (const m of messages) {
      if (ambiguous.has(m.id)) continue;
      const outputs: ImageArtifact[] = [];
      for await (const { metadata } of this.collect(m, context)) outputs.push(metadata);
      if (outputs.length) m.artifacts = outputs;
    }
  }

  async chunk(message: Message, context: DesktopImages | undefined, id: string, offset: number): Promise<RpcResult<"artifact.get">> {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset % MEDIA_LIMITS.fileBytes) throw missing();
    for await (const { metadata, data } of this.collect(message, context, id)) {
      if (!data || metadata.id !== id || offset >= data.length) continue;
      const end = Math.min(data.length, offset + MEDIA_LIMITS.fileBytes);
      const { name, bytes, mime } = metadata;
      return { name, bytes, mime, data: data.subarray(offset, end).toString("base64"),
        ...(end < bytes && { nextOffset: end }) };
    }
    throw missing();
  }

  private async *collect(message: Message, context: DesktopImages | undefined, wanted?: string) {
    if (message.role !== "assistant" || message.phase === "commentary") return;
    const seen = new Set<string>();
    const threadRoot = context && /^[\w-]+$/.test(context.thread) ? join(context.base, context.thread) : undefined;
    if (context) {
      for (const ref of context.generations.get(message.id) ?? []) {
        let output: Output | undefined;
        try {
          const cached = this.native.get(ref);
          // Revalidate requested bytes on every chunk. Other images on the
          // same turn count towards the limit without repeated decoding.
          if (cached && cached.id !== wanted) output = { metadata: cached };
          else {
            const item = context.read(ref);
            if (item?.data) {
              output = image(item.data, item.name, item.id);
              if (output) this.native.set(ref, output.metadata);
            } else if (item?.path && threadRoot && item.name && resolve(item.path) === join(threadRoot, item.name)) {
              output = await this.files.read(resolve(item.path), [threadRoot], wanted);
            }
          }
        } catch { /* A missing image must not hide the rest of a public event. */ }
        if (!output || seen.has(output.metadata.id)) continue;
        seen.add(output.metadata.id);
        yield output;
        if (seen.size === MEDIA_LIMITS.files) return;
      }
    }
    if (message.partial || message.truncated || (!threadRoot && !this.roots.length)) return;
    for (const path of outputPaths(message.text)) {
      // The private generated_images tree stays split by thread, even
      // when a configured export directory is an ancestor of that tree.
      const roots = context && isInsideRoot(path, context.base) ? threadRoot ? [threadRoot] : [] : this.roots;
      const output = await this.files.read(path, roots, wanted).catch(() => undefined);
      if (!output || seen.has(output.metadata.id)) continue;
      seen.add(output.metadata.id);
      yield output;
      if (seen.size === MEDIA_LIMITS.files) return;
    }
  }
}

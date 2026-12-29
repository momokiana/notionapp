import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { IMAGE_ARTIFACT_MAX_BYTES, MEDIA_LIMITS, type ImageArtifact } from "@xiaoaixiaoai/protocol";
import { detectImageMime, isInsideRoot, normalizeCandidatePath } from "./media.ts";

/** Only local image destinations explicitly referenced in a public answer.
 * Never expand a glob, scan the project, follow a network URL or execute a link. */
export function outputPaths(text: string) {
  const found = new Set<string>();
  const add = (s: string) => {
    if (found.size >= MEDIA_LIMITS.files * 2 || s.length > 4096) return;
    try {
      let path = s.trim();
      if (/^file:\/\//i.test(path)) {
        if (new URL(path).hostname) return;
      } else {
        if (path.includes("%")) path = decodeURIComponent(path);
        if (process.platform === "win32" && /^\/[A-Za-z]:[\\/]/.test(path)) path = path.slice(1);
      }
      path = normalizeCandidatePath(path);
      if (/^[\\/]{2}|[\p{Cc}\p{Cf}]/u.test(path) || path.slice(2).includes(":")) return;
      if (/\.(?:png|webp|jpe?g|gif)$/i.test(path)) found.add(resolve(path));
    } catch { /* A broken link is not an error in the rest of the conversation. */ }
  };
  // Allow spaces, parentheses and non-Latin filenames. A remote URL's
  // path is not a separate candidate.
  for (const line of text.split(/\r?\n/)) {
    for (const m of line.matchAll(/\]\(\s*<?([^<>\n]{1,4096}?\.(?:png|webp|jpe?g|gif))>?\s*\)/ig)) add(m[1]!);
    for (const m of line.matchAll(/(?:^|[\s<"'「（(：\x60])((?:file:\/\/\/|[A-Za-z]:[\\/]|\x7e[\\/]|\/(?!\/))[^<>"'「」\x60]{1,4096}?\.(?:png|webp|jpe?g|gif))(?=$|[\s)）\x60」>,，。"'、；;])/ig)) add(m[1]!);
    if (found.size >= MEDIA_LIMITS.files * 2) break;
  }
  return [...found];
}

export type Output = { metadata: ImageArtifact; data?: Buffer };

export function image(data: Buffer, name: string | undefined, stem?: string): Output | undefined {
  const mime = detectImageMime(data);
  if (!mime || data.length > IMAGE_ARTIFACT_MAX_BYTES) return;
  const id = createHash("sha256").update(data).digest("hex");
  return {
    metadata: { id, mime, bytes: data.length, name: name ?? stem + "." + mime.split("/")[1] },
    data,
  };
}

/** A file is visible only through a referenced path in this source's roots.
 * Check both logical and physical containment before opening, and the file
 * identity again afterwards. Cache metadata only, never serve cached bytes. */
export class OutputFiles {
  private cache = new Map<string, { stamp: string; metadata: ImageArtifact }>();

  async read(path: string, roots: readonly string[], wanted?: string): Promise<Output | undefined> {
    const name = basename(path);
    if (!name || name.length > 255 || /[\p{Cc}\p{Cf}\\/:]/u.test(name) ||
        !roots.some(root => isInsideRoot(path, root))) return;
    const actual = await realpath(path);
    // A junction replacing a session directory must not redirect the read.
    const same = (a: string, b: string) => sep === "\\" ? a.toLowerCase() === b.toLowerCase() : a === b;
    if (!same(resolve(actual), path)) return;
    const info = await lstat(actual, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n || info.size <= 0n || info.size > IMAGE_ARTIFACT_MAX_BYTES) return;
    const fingerprint = (s: typeof info) => [s.dev,s.ino,s.size,s.ctimeNs,s.mtimeNs].join("/");
    const stamp = fingerprint(info);
    const known = this.cache.get(actual);
    if (known?.stamp === stamp && known.metadata.id !== wanted) return { metadata: known.metadata };
    const file = await open(actual, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      if (stamp !== fingerprint(await file.stat({ bigint: true }))) return;
      const data = Buffer.allocUnsafe(Number(info.size));
      let at = 0;
      while (at < data.length) {
        const { bytesRead } = await file.read(data, at, data.length - at, at);
        if (!bytesRead) return;
        at += bytesRead;
      }
      if (stamp !== fingerprint(await file.stat({ bigint: true })) ||
          stamp !== fingerprint(await lstat(actual, { bigint: true })) ||
          !same(await realpath(actual), actual)) return;
      const result = image(data, name);
      if (result) {
        if (this.cache.size >= 256) this.cache.delete(this.cache.keys().next().value!);
        this.cache.set(actual, { stamp, metadata: result.metadata });
      }
      return result;
    } finally { await file.close(); }
  }
}

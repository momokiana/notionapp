import { readFile, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { MEDIA_LIMITS } from "@xiaoaixiaoai/protocol";

export interface ReadImageResult {
  name: string;
  mime: string;
  bytes: number;
  data: string;
}

/** Detects real image MIME from magic bytes; never trusts the filename extension. */
export function detectImageMime(b: Buffer): (typeof MEDIA_LIMITS.mimes)[number] | null {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length > 6 && (b.toString("latin1", 0, 6) === "GIF87a" || b.toString("latin1", 0, 6) === "GIF89a")) return "image/gif";
  if (b.length > 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}

function normalizeCandidatePath(rawPath: string, cwd?: string): string {
  let p = rawPath.trim();
  if (!p || p.includes("\0")) throw new Error("图片路径无效");
  if (/^https?:\/\//i.test(p)) throw new Error("不支持直接读取网络链接");
  if (/^file:\/\//i.test(p)) {
    try {
      p = fileURLToPath(p);
    } catch {
      throw new Error("file:// 图片路径格式无效");
    }
  }
  if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) {
    p = join(homedir(), p.slice(2));
  }
  if (!isAbsolute(p)) {
    if (!cwd) throw new Error("相对路径需要提供对应 agent 的工作目录");
    p = resolve(cwd, p);
  }
  return p;
}

function isInsideRoot(filePath: string, rootPath: string): boolean {
  const norm = (s: string) => (process.platform === "win32" ? s.toLowerCase() : s);
  const f = norm(filePath);
  const r = norm(rootPath).replace(/[\\/]+$/, "");
  if (f === r) return true;
  const prefix = r.endsWith(sep) ? r : `${r}${sep}`;
  return f.startsWith(prefix);
}

/** Default user output roots where image-editing / generation tools commonly write outputs. */
export function defaultImageRoots(extra: string[] = []): string[] {
  const home = homedir();
  const envDirs = (process.env.XIAOAIXIAOAI_IMAGE_DIRS ?? "")
    .split(delimiter)
    .map((x) => x.trim())
    .filter(Boolean);
  return [
    ...extra,
    ...envDirs,
    tmpdir(),
    join(home, "Pictures"),
    join(home, "Desktop"),
    join(home, "Downloads"),
    join(home, ".gemini"),
  ].filter(Boolean);
}

/**
 * Safely reads a completed image file on the host after validating symlink-resolved
 * directory boundaries, file size, and magic bytes.
 */
export async function readSafeImage(
  rawPath: string,
  opts: { cwd?: string; extraRoots?: readonly string[]; maxBytes?: number } = {},
): Promise<ReadImageResult> {
  const maxBytes = opts.maxBytes ?? MEDIA_LIMITS.fileBytes;
  const candidate = normalizeCandidatePath(rawPath, opts.cwd);
  let realFile: string;
  try {
    realFile = await realpath(candidate);
  } catch {
    throw new Error("电脑上找不到这张图片文件");
  }

  const rootCandidates = [opts.cwd, ...(opts.extraRoots ?? [])].filter((x): x is string => Boolean(x && x.trim()));
  const realRoots = (
    await Promise.all(
      rootCandidates.map(async (r) => {
        try {
          return await realpath(r);
        } catch {
          return null;
        }
      }),
    )
  ).filter((x): x is string => x !== null);

  if (!realRoots.some((root) => isInsideRoot(realFile, root))) {
    throw new Error("图片不在允许的工作目录或输出目录内");
  }

  const st = await stat(realFile);
  if (!st.isFile()) throw new Error("目标路径不是普通文件");
  if (st.size <= 0) throw new Error("图片文件是空的");
  if (st.size > maxBytes) {
    throw new Error(`图片太大了（${(st.size / 1024 / 1024).toFixed(1)} MB，上限 ${Math.floor(maxBytes / 1024 / 1024)} MB）`);
  }

  const buf = await readFile(realFile);
  const mime = detectImageMime(buf);
  if (!mime) throw new Error("文件内容不是有效的 JPEG、PNG、WebP 或 GIF 图片");

  return {
    name: basename(realFile),
    mime,
    bytes: buf.length,
    data: buf.toString("base64"),
  };
}

import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, relative, sep, toNamespacedPath } from "node:path";
import { belongsToOwner, desktopIndex, desktopName, namedUniquely, type DesktopThread } from "./codex-desktop-directory.ts";
import { isRuntimeId } from "@xiaoaixiaoai/protocol";
import { normalizeCwd } from "./codex-local-runtime.ts";
import { CodexRuntimeError } from "./codex-runtime.ts";
import { row } from "./runtime-input.ts";

export type { DesktopThread };
const invalid = () => new CodexRuntimeError("thread_state_unverified");

/** Only the native index selects a file. Never discover a segment by glob,
 * modification time, title or by following another thread's history_base. */
function indexedFile(home: string, t: DesktopThread) {
  const db = desktopIndex(home);
  try {
    const extra = t.ownerHash ? ",creator_account_id,creator_user_id,agent_path" : "";
    const entry = db.prepare("SELECT rollout_path,cwd,name,title,archived,thread_source" + extra +
      " FROM threads WHERE id=?").get(t.id);
    if (!entry || entry.archived !== 0 || typeof entry.cwd !== "string" || normalizeCwd(entry.cwd) !== normalizeCwd(t.cwd) ||
        typeof entry.rollout_path !== "string" || !isAbsolute(entry.rollout_path) ||
        (t.ownerHash ? !belongsToOwner(entry, t.ownerHash) || desktopName(entry) !== t.name : (entry.name || entry.title) !== t.name) ||
        (entry.thread_source && !["user", "agent_created_thread"].includes(String(entry.thread_source)))) throw invalid();
    if (db.prepare("SELECT 1 FROM threads WHERE id<>? AND rollout_path=? LIMIT 1").get(t.id, entry.rollout_path)) throw invalid();
    if ((!t.ownerHash || t.canSend) && (!namedUniquely(db, t.id, t.name) ||
        (t.ownerHash && entry.name !== t.name))) throw invalid();
    // native resolves both normal and extended Win32 paths, including junctions.
    const file = realpathSync.native(entry.rollout_path);
    const child = relative(toNamespacedPath(join(home, "sessions")), toNamespacedPath(file));
    if (isAbsolute(child) || child === ".." || child.startsWith(".." + sep) ||
        basename(entry.rollout_path) !== basename(file)) throw invalid();
    return file;
  } finally { db.close(); }
}

/** Read the header only. The transcript reader handles the much larger
 * body incrementally and verifies the ordinal sequence from this point. */
function header(fd: number) {
  const block = Buffer.allocUnsafe(32 * 1024);
  const pieces: Buffer[] = [];
  for (let at = 0; at < 1024 * 1024;) {
    const n = readSync(fd, block, 0, block.length, at);
    if (!n) break;
    const end = block.subarray(0, n).indexOf(10);
    pieces.push(Buffer.from(block.subarray(0, end < 0 ? n : end)));
    at += n;
    if (end >= 0) break;
  }
  if (!pieces.length) return;
  return row(JSON.parse(Buffer.concat(pieces).toString("utf8")));
}

function origin(t: DesktopThread, first: ReturnType<typeof header>, segmented: boolean) {
  if (first?.type !== "session_meta") {
    // Older unpaginated logs can begin directly at a public event.
    if (segmented || first?.ordinal !== undefined) throw invalid();
    return;
  }
  const meta = row(first.payload);
  if (!meta || meta.id !== t.id || (meta.session_id !== undefined && meta.session_id !== t.id) ||
      typeof meta.cwd !== "string" || !isAbsolute(meta.cwd) || normalizeCwd(meta.cwd) !== normalizeCwd(t.cwd)) throw invalid();
  if (meta.history_mode !== "paginated") {
    if (segmented || meta.history_base != null) throw invalid();
    return;
  }
  const ordinal = first.ordinal;
  if (typeof ordinal !== "number" || !Number.isSafeInteger(ordinal) || ordinal < 0) throw invalid();
  if (!ordinal && !segmented && meta.history_base == null) return { ordinal };
  const base = row(meta.history_base);
  if (!base || !isRuntimeId(base.thread_id) || base.end_ordinal_exclusive !== ordinal ||
      typeof base.end_byte_offset !== "number" || !Number.isSafeInteger(base.end_byte_offset) ||
      base.end_byte_offset <= 0 || ordinal === 0) throw invalid();
  // A paginated continuation carries the original thread ID in all three
  // fields. A fork may have an external base; only its own file is readable.
  if (segmented && (meta.session_id !== t.id || base.thread_id !== t.id)) throw invalid();
  return { ordinal, priorBytes: base.thread_id === t.id ? base.end_byte_offset : undefined };
}

const pageSuffix = /^_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function desktopSource(home: string, t: DesktopThread) {
  try {
    const file = indexedFile(home, t);
    const name = basename(file, ".jsonl");
    const stem = name.replace(/^rollout-(?:\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-)?/, "");
    const suffix = stem.slice(t.id.length);
    if (!file.endsWith(".jsonl") || name === stem || !stem.startsWith(t.id) || (suffix && !pageSuffix.test(suffix)))
      throw invalid();
    const fd = openSync(file, "r");
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw invalid();
      const cursor = origin(t, header(fd), !!suffix);
      const segment = createHash("sha256").update(JSON.stringify([
        t.id, toNamespacedPath(file), stat.dev, stat.ino, stat.birthtimeMs, cursor?.ordinal,
      ])).digest("hex");
      return { file, dev: stat.dev, ino: stat.ino, segment, firstOrdinal: cursor?.ordinal,
        priorBytes: cursor?.priorBytes, anchorScope: suffix ? segment : undefined };
    } finally { closeSync(fd); }
  } catch { throw invalid(); }
}

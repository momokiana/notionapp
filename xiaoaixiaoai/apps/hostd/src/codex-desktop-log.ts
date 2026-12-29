import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync, statSync, type Stats } from "node:fs";
import { setImmediate as yieldIO } from "node:timers/promises";
import { IMAGE_ARTIFACT_MAX_BYTES, isCurrentObservation, RUNTIME_DETAIL_LIMIT, type RuntimeObservation } from "@xiaoaixiaoai/protocol";
import { readGeneration, type Generation } from "./codex-image.ts";
import {
  DesktopProjection, recordText, unknownTranscript, type DesktopRecord, type LogPosition, type Transcript,
} from "./codex-desktop-transcript.ts";
import { commentaryEnvelope } from "./codex-desktop-progress.ts";
import { historyChanged, historyPage } from "./codex-desktop-history.ts";
import { row } from "./runtime-input.ts";

export type { DesktopRecord };
export interface DesktopPage extends Transcript {
  dev: number;
  ino: number;
  size: number;
  nextOrdinal?: number;
  records: readonly DesktopRecord[];
  readPage(limit: number, before?: string): ReturnType<typeof historyPage>;
  locate(id: string): (DesktopRecord & { text: string }) | undefined;
  image(ref: Generation): ReturnType<typeof readGeneration>;
  verifiable(turnId: string): boolean;
}

const BLOCK = 512 * 1024;
const MAX_PUBLIC_ROW = 16 * 1024 * 1024;
const invalid = () => new Error("Unverified desktop log");
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function readAt(fd: number, offset: number, length: number) {
  const buf = Buffer.allocUnsafe(length);
  let n = 0;
  while (n < length) {
    const amount = readSync(fd, buf, n, length - n, offset + n);
    if (!amount) throw invalid();
    n += amount;
  }
  return buf;
}

function sameFile(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs;
}
function unchanged(a: Stats, b: Stats) {
  return sameFile(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

// A tool result or inline image can be many MiB in one JSONL row. Keep
// the JSON structure (including top-level type and ordinal) without retaining
// giant strings. Never expose this projection as a chat message. A candidate
// public row must be decoded again from the original bytes.
class LargeRow {
  private bytes = Buffer.allocUnsafe(BLOCK);
  private used = 0;
  private quote = -1;
  private escape = false;
  private skip = false;
  private depth = 0;
  private omitted = 0;

  feed(chunk: Buffer) {
    for (const byte of chunk) {
      if (this.quote >= 0) {
        if (byte < 32) throw invalid();
        if (this.escape) this.escape = false;
        else if (byte === 92) this.escape = true;
        else if (byte === 34) { this.quote = -1; this.skip = false; }
        if (this.omitted || this.skip) continue;
        if (this.quote >= 0 && this.used - this.quote > 1024) {
          this.used = this.quote + 1;
          this.skip = true;
          continue;
        }
      } else if (byte === 34) this.quote = this.used;
      else if (byte === 91 || byte === 123) {
        // Arrays (notably compacted replacement_history) and objects below
        // payload.item cannot carry envelope fields. Keep a placeholder so
        // an ordinal following the payload is still parsed at the top level.
        if (this.omitted || byte === 91 || this.depth >= 3) this.omitted++;
        else this.depth++;
      } else if (byte === 93 || byte === 125) {
        if (this.omitted) {
          if (!--this.omitted) this.bytes[this.used++] = 48;
          continue;
        }
        this.depth--;
      }
      if (this.omitted) continue;
      if (this.used === BLOCK) throw invalid();
      this.bytes[this.used++] = byte;
    }
  }

  value() {
    return this.bytes.subarray(0, this.used);
  }
}

function publicContent(event: Record<string, unknown>) {
  if (commentaryEnvelope(event)) return true;
  if (event.type !== "event_msg") return false;
  const p = row(event.payload);
  if (!p) return false;
  if (p.type === "task_complete" || p.type === "turn_aborted" || p.type === "user_message") return true;
  const item = row(p.item);
  return p.type === "item_completed" && (item?.type === "UserMessage" ||
    (item?.type === "FunctionCallOutput" && item.namespace === "codex_app" && item.kind === "delegation"));
}

function decode(bytes: Buffer) {
  try { return row(JSON.parse(bytes.toString("utf8"))); } catch { return; }
}

/** One index per explicitly authorized thread. Private rows are discarded
 * as they are consumed. Only a partial line survives a chunk boundary. */
class Index {
  readonly projection: DesktopProjection;
  offset = 0;
  lineStart = 0;
  nextOrdinal?: number;
  private partial?: Buffer;
  private large?: LargeRow;
  private checks: LogPosition[] = [];
  private readonly statusOnly: boolean;

  constructor(thread: string, firstOrdinal?: number, segment?: string, statusOnly = false) {
    this.statusOnly = statusOnly;
    this.projection = new DesktopProjection(thread, statusOnly ? 0 : RUNTIME_DETAIL_LIMIT, segment);
    this.nextOrdinal = firstOrdinal;
  }

  private line(fd: number, bytes: Buffer, length: number) {
    if (this.large) {
      this.large.feed(bytes);
      bytes = this.large.value();
    } else if (this.partial) bytes = Buffer.concat([this.partial, bytes]);
    let event = decode(bytes);
    if (!event) {
      // A corrupt legacy row loses all earlier anchors. A paginated log
      // cannot prove a continuous sequence until the offending row is fixed.
      if (this.nextOrdinal !== undefined) throw invalid();
      this.projection.gap();
      this.partial = this.large = undefined;
      return;
    }
    if (this.nextOrdinal !== undefined) {
      if (event.ordinal !== this.nextOrdinal || !Number.isSafeInteger(this.nextOrdinal) ||
          (this.lineStart === 0 && event.type !== "session_meta")) throw invalid();
      this.nextOrdinal++;
    }
    if (event.type === "session_meta" && this.lineStart !== 0) throw invalid();
    if (this.large && !this.statusOnly && publicContent(event)) {
      if (length > MAX_PUBLIC_ROW) throw invalid();
      bytes = readAt(fd, this.lineStart, length);
      event = decode(bytes);
      if (!event) throw invalid();
    }
    if (event.type === "event_msg" || (!this.statusOnly && commentaryEnvelope(event))) {
      const p = row(event.payload);
      const cacheable = p?.type === "task_started" || (!this.statusOnly && publicContent(event));
      this.projection.append(event, { offset: this.lineStart, length, digest: cacheable ? digest(bytes) : "" });
    }
    this.partial = this.large = undefined;
  }

  scan(fd: number, end: number) {
    while (this.offset < end) {
      const block = readAt(fd, this.offset, Math.min(BLOCK, end - this.offset));
      let begin = 0;
      for (;;) {
        const lf = block.indexOf(10, begin);
        if (lf < 0) break;
        this.line(fd, block.subarray(begin, lf), this.offset + lf - this.lineStart);
        begin = lf + 1;
        this.lineStart = this.offset + begin;
      }
      if (begin < block.length) {
        const tail = block.subarray(begin);
        if (this.partial) {
          this.large = new LargeRow();
          this.large.feed(this.partial);
          this.partial = undefined;
        }
        if (this.large) this.large.feed(tail);
        else this.partial = Buffer.from(tail);
      }
      this.offset += block.length;
    }
    const width = Math.min(4096, this.offset);
    const offsets = new Set([0, this.offset - width]);
    this.checks = [...offsets].map(offset => ({offset, length: width, digest: digest(readAt(fd, offset, width))}));
  }

  continues(fd: number) {
    const checks = [...this.checks];
    if (this.projection.start) {
      checks.push(this.projection.start);
      checks.push(...this.projection.progressPositions());
      for (let i = this.projection.records.length - 1; i >= 0; i--) {
        const ref = this.projection.records[i]!;
        if (ref.offset < this.projection.start.offset) break;
        checks.push(ref);
      }
    }
    return checks.every(p => digest(readAt(fd, p.offset, p.length)) === p.digest);
  }
}

interface Entry {
  file: string;
  firstOrdinal?: number;
  segment?: string;
  stamp: Stats;
  index: Index;
  rejected?: boolean;
}
interface Known {
  observation: RuntimeObservation;
  through: number;
  rewritten?: boolean;
}

function empty(stamp: Stats): DesktopPage {
  return { ...unknownTranscript(), size: stamp.size, dev: stamp.dev, ino: stamp.ino,
    readPage: (_limit, before) => {
      if (before !== undefined) throw historyChanged();
      return { messages: [], positions: new Map<string, string>(), nextBefore: null };
    },
    records: [], image: () => undefined, locate: () => undefined, verifiable: () => false };
}

export class DesktopLog {
  private readonly entries = new Map<string, Entry>();
  private readonly known = new Map<string, Known>();
  private generation = 0;
  private readonly statusOnly: boolean;
  private readonly warming = new Set<Entry>();

  constructor(statusOnly = false) { this.statusOnly = statusOnly; }

  retain(ids: ReadonlySet<string>) {
    for (const id of this.entries.keys()) if (!ids.has(id)) this.entries.delete(id);
    for (const id of this.known.keys()) if (!ids.has(id)) this.known.delete(id);
  }

  /** A cold multi-GB log must not block publication of newer sessions. Yield
   * between chunks, cancel on removal/replacement, and publish only complete evidence. */
  private async warm(thread: string, entry: Entry) {
    if (this.warming.has(entry)) return;
    this.warming.add(entry);
    try {
      while (!entry.rejected && entry.index.offset < entry.stamp.size) {
        await yieldIO();
        if (this.entries.get(thread) !== entry) return;
        this.load(thread, entry.file, entry.firstOrdinal, entry.segment, 4 * BLOCK);
      }
    } catch {
      // A subsequent poll will verify the current indexed file again.
    } finally { this.warming.delete(entry); }
  }

  /** Cold reads yield between bounded chunks so a large authorized profile
   * cannot monopolize the host heartbeat. A send never waits or warms up. */
  async prepare(thread: string, file: string, firstOrdinal?: number, segment?: string) {
    const generation = this.generation;
    while (this.generation === generation) {
      const entry = this.load(thread, file, firstOrdinal, segment, 4 * BLOCK);
      if (entry.rejected || entry.index.offset >= entry.stamp.size) return;
      await yieldIO();
    }
  }

  private load(thread: string, file: string, firstOrdinal: number | undefined, segment: string | undefined, budget: number) {
    const fd = openSync(file, "r");
    try {
      const stamp = fstatSync(fd);
      let entry = this.entries.get(thread);
      if (entry && (entry.file !== file || entry.firstOrdinal !== firstOrdinal || entry.segment !== segment ||
          !sameFile(entry.stamp, stamp) || (!unchanged(entry.stamp, stamp) &&
            (stamp.size < entry.index.offset || (!entry.rejected && stamp.size <= entry.stamp.size) ||
              !entry.index.continues(fd))))) {
        const known = this.known.get(thread);
        if (known) known.rewritten = true;
        entry = undefined;
      }
      // A repaired rejected suffix is not a rewrite of the preceding verified
      // turn. Retry it on file changes, retaining the lifecycle watermark.
      if (entry?.rejected && !unchanged(entry.stamp, stamp)) entry = undefined;
      if (!entry) {
        entry = {file, segment, firstOrdinal, stamp, index: new Index(thread, firstOrdinal, segment, this.statusOnly)};
        this.entries.set(thread, entry);
      }
      if (entry.index.offset < stamp.size && !entry.rejected) {
        try {
          entry.index.scan(fd, Math.min(stamp.size, entry.index.offset + budget));
        } catch {
          entry.rejected = true;
        }
      }
      entry.stamp = stamp;
      const after = fstatSync(fd);
      if (!unchanged(after, statSync(file))) {
        this.entries.delete(thread);
        throw invalid();
      }
      if (!unchanged(stamp, after)) {
        // A writer may append during a cold scan. Never publish that
        // intermediate page, but keep the verified prefix for the next pass.
        if (!sameFile(stamp, after) || after.size <= stamp.size || !entry.index.continues(fd)) {
          this.entries.delete(thread);
          throw invalid();
        }
        entry.stamp = after;
      }
      return entry;
    } finally { closeSync(fd); }
  }

  read(thread: string, file: string, firstOrdinal?: number, segment?: string, background = false): DesktopPage {
    const entry = this.load(thread, file, firstOrdinal, segment, background ? BLOCK : 16 * BLOCK);
    const { index, stamp } = entry;
    if (background && index.offset < stamp.size) void this.warm(thread, entry);
    if (entry.rejected || index.lineStart !== stamp.size) return empty(stamp);
    const page = index.projection.snapshot();
    const known = this.known.get(thread);
    if (!isCurrentObservation(known?.observation, page.observation) ||
        (known && known.observation.turnId === page.observation.turnId && (known.rewritten || page.through < known.through))) {
      return empty(stamp);
    }
    this.known.set(thread, { observation: { ...page.observation }, through: page.through });
    const current = () => this.entries.get(thread) === entry && unchanged(stamp, entry.stamp);
    const records = index.projection.records.slice();
    return {
      ...page, size: stamp.size, dev: stamp.dev, ino: stamp.ino,
      nextOrdinal: index.nextOrdinal, records,
      readPage: (limit, before) => {
        if (!current()) throw historyChanged();
        const scope = JSON.stringify([thread, file, segment, stamp.dev, stamp.ino, stamp.birthtimeMs]);
        const fd = before === undefined ? undefined : openSync(file, "r");
        try {
          if (fd !== undefined && !unchanged(stamp, fstatSync(fd))) throw historyChanged();
          const result = historyPage(index.projection.history, page.messages, scope, limit, before, ref => {
            const bytes = readAt(fd!, ref.offset, ref.length);
            if (digest(bytes) !== ref.digest) throw historyChanged();
            const text = recordText(thread, ref, decode(bytes));
            if (text === undefined) throw historyChanged();
            return text;
          });
          if (fd !== undefined && !unchanged(stamp, statSync(file))) throw historyChanged();
          return result;
        } finally { if (fd !== undefined) closeSync(fd); }
      },
      verifiable: turnId => current() && index.projection.verifiable(turnId),
      image: ref => {
        if (!current() || ref.length > IMAGE_ARTIFACT_MAX_BYTES * 2) return;
        const fd = openSync(file, "r");
        try {
          if (!unchanged(stamp, fstatSync(fd))) return;
          const event = decode(readAt(fd, ref.offset, ref.length));
          if (!unchanged(stamp, statSync(file))) return;
          return readGeneration(event, thread, ref);
        } finally { closeSync(fd); }
      },
      locate: id => {
        const ref = records.find(m => m.id === id);
        if (!ref || !current()) return;
        const fd = openSync(file, "r");
        try {
          if (!unchanged(stamp, fstatSync(fd))) return;
          const bytes = readAt(fd, ref.offset, ref.length);
          if (digest(bytes) !== ref.digest || !unchanged(stamp, statSync(file))) return;
          const text = recordText(thread, ref, decode(bytes));
          return text === undefined ? undefined : { ...ref, text };
        } finally { closeSync(fd); }
      },
    };
  }

  clear() {
    this.generation++;
    this.entries.clear();
    this.known.clear();
  }
}

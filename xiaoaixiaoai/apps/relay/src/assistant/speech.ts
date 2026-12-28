/**
 * Speech formatting, length limits and the spoken line / notes split.
 * Astra owns the wording. This module has no model or state.
 */
import { randomUUID } from "node:crypto";
import type { AssistantItem, NoticeVerdict } from "@xiaoaixiaoai/protocol";
import { timeZone, zonedParts } from "./timezone.ts";

export type VoiceMood = "daily" | "cheerful" | "tease" | "soft" | "serious";
/** Audible equivalent of the source badge. This never implies which
 * recipient the owner meant or what happened in another exchange. */
export const deliveryCue = "说说我的看法。";
/** Include an audible source for every exposed passage. The cue is
 * outside the indexed text, including for a translation or a story. */
export function playbackCue(dialogue?: AssistantItem["dialogue"]) {
  if (!dialogue?.deliveryUnchecked || dialogue.start !== undefined) return "";
  if (dialogue.draftsOnly) return "当时可查的代发都还没发出。" +
    (dialogue.purpose === "creation" ? "下面是创作或译文。" : "下面只作交流。");
  if (dialogue.purpose === "creation") return "下面是创作或译文。";
  if (dialogue.purpose === "explanation") return "我的理解是，";
  if (dialogue.purpose === "company") return "这段只作交流。";
  return deliveryCue;
}
export const VOICE_MOODS: readonly VoiceMood[] = ["daily", "cheerful", "tease", "soft", "serious"];

const MOOD_ALIASES: Record<string, VoiceMood> = {
  daily: "daily",
  normal: "daily",
  casual: "daily",
  neutral: "daily",
  日常: "daily",
  普通: "daily",
  cheerful: "cheerful",
  happy: "cheerful",
  bright: "cheerful",
  excited: "cheerful",
  开心: "cheerful",
  高兴: "cheerful",
  惊喜: "cheerful",
  欢快: "cheerful",
  tease: "tease",
  playful: "tease",
  proud: "tease",
  smug: "tease",
  调侃: "tease",
  俏皮: "tease",
  得意: "tease",
  撒娇: "tease",
  soft: "soft",
  gentle: "soft",
  comfort: "soft",
  warm: "soft",
  caring: "soft",
  sad: "soft",
  温柔: "soft",
  轻声: "soft",
  安慰: "soft",
  关心: "soft",
  serious: "serious",
  calm: "serious",
  warn: "serious",
  urgent: "serious",
  alert: "serious",
  认真: "serious",
  严肃: "serious",
  提醒: "serious",
};

const MOOD_TAG_RE = /^\s*[\[【]\s*(?:mood|语气|情绪)\s*[:：]\s*([a-z\u4e00-\u9fff_-]+)\s*[\]】]\s*/i;
const PARTIAL_MOOD_PREFIX_RE = /^[\[【](?:m(?:ood?)?|情(?:绪)?|语(?:气)?)(?:\s*[:：][^\n\]】]{0,24})?$/i;

/** Only one leading, recognized tag is metadata. Everything else is text. */
export function extractVoiceMood(raw: string): { mood?: VoiceMood; text: string } {
  const tag = MOOD_TAG_RE.exec(raw);
  const key = tag?.[1]?.toLowerCase();
  return tag && key && Object.hasOwn(MOOD_ALIASES, key)
    ? { mood: MOOD_ALIASES[key], text: raw.slice(tag[0].length) } : { text: raw };
}

/** Prevents incomplete `[mood:...` tokens from flashing in streaming draft bubbles. */
export function stripPartialMoodPrefix(raw: string): string {
  const withoutDone = extractVoiceMood(raw).text.trimStart();
  if (withoutDone === "[" || withoutDone === "【" || PARTIAL_MOOD_PREFIX_RE.test(withoutDone)) {
    return "";
  }
  return withoutDone;
}

/** Untagged speech uses the neutral voice. Notice severity is structured. */
export function inferVoiceMood(_text: string, hint?: { verdict?: NoticeVerdict; error?: boolean }): VoiceMood {
  return hint?.error || hint?.verdict === "failed" || hint?.verdict === "decide" ? "serious" : "daily";
}

function readVersionDigits(raw: string): string {
  return raw
    .split(".")
    .map((seg) => {
      const n = Number(seg);
      return Number.isInteger(n) && n >= 0 && n <= 99 ? (n === 0 ? "零" : cnNumber(n)) : seg;
    })
    .join("点");
}

/** Normalizes symbols and versions into natural spoken Chinese right before TTS synthesis. */
export function normalizeSpokenForTts(text: string): string {
  return text
    .replace(/\b[vV](\d+(?:\.\d+){1,3})\b/g, (_m, ver: string) => readVersionDigits(ver))
    .replace(/(\d+(?:\.\d+)?)%/g, "百分之$1")
    .replace(/[…]+|\.{3,}/g, "，")
    .replace(/[~～]+(?=$)/g, "。")
    .replace(/[~～]+(?=[。！？!?，,；;])/g, "")
    .replace(/[~～]+/g, "，")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^哇[，,、！!\s]+/, "")
    .replace(/^哼哼+[，,、！!\s]+/, "哈哈，");
}

export interface TtsClauseResult {
  sampleRate: number;
  chunksBase64: string[];
  cancelled?: boolean;
}

/** Streams TTS clauses sequentially while prefetching the next clause on GPU to eliminate inter-sentence gaps. */
export async function streamPrefetchedClauses(opts: {
  clauses: readonly string[];
  isAborted: () => boolean;
  synthesize: (clause: string, requestId: string) => Promise<TtsClauseResult>;
  onStartReq?: (requestId: string) => void;
  onFinishReq?: (requestId: string) => void;
  onClause: (clause: string, res: TtsClauseResult) => Promise<boolean> | boolean;
  prefetchAhead?: number;
}): Promise<boolean> {
  const ahead = Math.max(0, Math.min(2, opts.prefetchAhead ?? 1));
  type Outcome = { ok: true; res: TtsClauseResult } | { ok: false; err: unknown };
  const inFlight = new Map<number, Promise<Outcome>>();

  const launch = (idx: number) => {
    if (idx >= opts.clauses.length || inFlight.has(idx) || opts.isAborted()) return;
    const reqId = randomUUID().toLowerCase();
    opts.onStartReq?.(reqId);
    const wrapped = opts
      .synthesize(opts.clauses[idx]!, reqId)
      .then((res): Outcome => ({ ok: true, res }))
      .catch((err: unknown): Outcome => ({ ok: false, err }))
      .finally(() => {
        opts.onFinishReq?.(reqId);
      });
    inFlight.set(idx, wrapped);
  };

  for (let i = 0; i < opts.clauses.length; i++) {
    if (opts.isAborted()) return false;
    launch(i);
    for (let k = 1; k <= ahead; k++) launch(i + k);

    const outcome = await inFlight.get(i)!;
    inFlight.delete(i);
    if (opts.isAborted()) return false;
    if (!outcome.ok) throw outcome.err;
    if (outcome.res.cancelled) return false;

    const proceed = await opts.onClause(opts.clauses[i]!, outcome.res);
    if (!proceed) return false;
  }
  return true;
}

export const MAX_KEEP = 600;

export function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

export function clip(s: string, n: number): string {
  const chars = Array.from(s);
  return chars.length > n ? `${chars.slice(0, n).join("")}…` : s;
}

/** The app speaks without emoji; models sometimes add them anyway. */
export function noEmoji(s: string): string {
  return s.replace(/( ?)[\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{20E3}\u{1F3FB}-\u{1F3FF}]+( ?)/gu, (_m, a: string, b: string) => (a && b ? " " : "")).trim();
}

export function stripMd(s: string): string {
  return s.replace(/```[\s\S]*?```/g, " ").replace(/[*_`#>|]/g, "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
}

/** One spoken line: no markdown marks, no emoji, no line breaks. */
export function speakable(s: string): string {
  return oneLine(noEmoji(stripMd(s).replace(/^\s*[-•·]\s+/gm, "")));
}

function capBlock(s: string, max: number): string {
  const t = s
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.trim())
    .join("\n");
  return clip(noEmoji(t), max);
}

/** Splits at the first line that is exactly `---`. */
function atSeparator(raw: string): [string, string] {
  const lines = raw.replace(/\r/g, "").split("\n");
  const i = lines.findIndex((l) => l.trim() === "---");
  return i < 0 ? [raw, ""] : [lines.slice(0, i).join("\n"), lines.slice(i + 1).join("\n")];
}

/**
 * The backend's answer during a call: `say` is spoken as is, `keep` goes to the
 * voice silently so it can answer follow-ups without another round.
 */
export function splitScript(raw: string): { say: string; keep: string } {
  let [line, notes] = atSeparator(raw);
  if (!line.trim() && notes.trim()) {
    const rest = notes.split("\n").filter((l) => l.trim());
    line = rest.shift() ?? "";
    notes = rest.join("\n");
  }
  // The provider can separate notes explicitly. A time/buffer limit is
  // never a semantic boundary, even after a complete first sentence.
  // Preserve option boundaries and literal identifiers in the transcript.
  // TTS normalization belongs at the audio boundary.
  return { say: noEmoji(line.replace(/\*\*([^*\n]+)\*\*/g, "$1")), keep: capBlock(notes, MAX_KEEP) };
}

const DIGITS = "零一二三四五六七八九";

/** 0–99 the way it is said: 两 for a lone 2, 十二, 二十, 三十五. */
export function cnNumber(n: number): string {
  const v = Math.max(0, Math.round(n));
  if (v > 99) return String(v);
  if (v === 2) return "两";
  if (v < 10) return DIGITS[v]!;
  const tens = Math.floor(v / 10);
  const ones = v % 10;
  return `${tens === 1 ? "" : DIGITS[tens]}十${ones ? DIGITS[ones] : ""}`;
}

/** A rough duration for the ear: 六分钟, 一个半小时, 两天. */
export function spokenFor(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 1) return "不到一分钟";
  if (m < 60) return `${cnNumber(m)}分钟`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 >= 30 ? `${cnNumber(h)}个半小时` : `${cnNumber(h)}个小时`;
  return `${cnNumber(Math.floor(h / 24))}天`;
}

const WEEKDAYS = "日一二三四五六";

/** 周五晚上八点二十, in the relay's time zone (POCKET_TIMEZONE) unless another is given. */
export function spokenTime(ts: number, zone = timeZone()): string {
  const { day, hour, minute } = zonedParts(ts, zone);
  const part = hour < 6 ? "凌晨" : hour < 9 ? "早上" : hour < 12 ? "上午" : hour === 12 ? "中午" : hour < 18 ? "下午" : "晚上";
  const h12 = hour % 12 || 12;
  const min = minute === 0 ? "" : minute === 30 ? "半" : minute < 10 ? `零${DIGITS[minute]}` : cnNumber(minute);
  return `周${WEEKDAYS[day]}${part}${cnNumber(h12)}点${min}`;
}

/** 周五 20:21, in the relay's time zone unless another is given. */
export function clockTime(ts: number, zone = timeZone()): string {
  const { day, hour, minute } = zonedParts(ts, zone);
  return `周${WEEKDAYS[day]} ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

const CN_DIGIT: Record<string, string> = { 零: "0", 一: "1", 二: "2", 两: "2", 三: "3", 四: "4", 五: "5", 六: "6", 七: "7", 八: "8", 九: "9" };

/** Names as speech recognition may write them: case, spaces, symbols and 中文数字 folded away. */
export function normName(s: string): string {
  return s
    .toLowerCase()
    .replace(/[零一二两三四五六七八九]/g, (c) => CN_DIGIT[c]!)
    .replace(/[\s\p{P}\p{S}]/gu, "");
}

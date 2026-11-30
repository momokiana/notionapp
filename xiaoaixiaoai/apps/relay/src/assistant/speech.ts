/**
 * Shaping what the assistant says: length limits, filler filters, the
 * "line / notes" hand-over to the voice and the wake-up verdict. No model, no
 * state. Design: docs/design/assistant-persona-harness.md (4.2, 4.6, 4.7).
 */
import { randomUUID } from "node:crypto";
import type { NoticeHighlight, NoticeVerdict } from "@xiaoaixiaoai/protocol";
import { timeZone, zonedParts } from "./timezone.ts";

export type VoiceMood = "daily" | "cheerful" | "tease" | "soft" | "serious";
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

const MOOD_TAG_RE = /[\[【]\s*(?:mood|语气|情绪)\s*[:：]\s*([a-z\u4e00-\u9fff_-]+)\s*[\]】]/gi;
const PARTIAL_MOOD_PREFIX_RE = /^[\[【](?:m(?:ood?)?|情(?:绪)?|语(?:气)?)(?:\s*[:：][^\n\]】]{0,24})?$/i;

/** Strips `[mood:...]` markers from assistant output and captures the first valid mood. */
export function extractVoiceMood(raw: string): { mood?: VoiceMood; text: string } {
  let mood: VoiceMood | undefined;
  const stripped = raw.replace(MOOD_TAG_RE, (_full, token: string) => {
    const mapped = MOOD_ALIASES[token.trim().toLowerCase()];
    if (mapped && !mood) mood = mapped;
    return " ";
  });
  const cleaned = stripped
    .replace(/^[ \t]+/, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/^[ \t]*\n+/, "");
  return { ...(mood ? { mood } : {}), text: cleaned };
}

/** Prevents incomplete `[mood:...` tokens from flashing in streaming draft bubbles. */
export function stripPartialMoodPrefix(raw: string): string {
  const withoutDone = extractVoiceMood(raw).text.trimStart();
  if (withoutDone === "[" || withoutDone === "【" || PARTIAL_MOOD_PREFIX_RE.test(withoutDone)) {
    return "";
  }
  return withoutDone;
}

/** Semantic fallback mood classifier when the LLM did not emit an explicit `[mood:...]` tag. */
export function inferVoiceMood(text: string, hint?: { verdict?: NoticeVerdict; error?: boolean }): VoiceMood {
  if (hint?.error || hint?.verdict === "failed" || hint?.verdict === "quota") return "serious";
  const t = text.trim();
  if (/(报错|出错|失败|挂了|卡住|异常|风险|危险|别删|别合并|注意一下|警告|阻塞|断连|超时|没成|限流|额度用完)/.test(t)) {
    return "serious";
  }
  if (
    hint?.verdict === "decide" ||
    /(辛苦了|辛苦啦|早点睡|早点休息|别太累|没关系|别担心|心疼|晚安|好好睡|陪着你|陪你|抱抱|委屈|难受|累了|休息一下|注意身体|慢点)/.test(t)
  ) {
    return "soft";
  }
  if (/(哈哈|嘿嘿|嘻嘻|哼哼|略略|小骄傲|夸我|厉害吧|猜猜|偷懒|捉弄|逗你|笨蛋|满格信号|同步率|才不是)/.test(t)) {
    return "tease";
  }
  if (
    hint?.verdict === "ok" ||
    hint?.verdict === "review" ||
    /(太好了|搞定啦|成了|跑通啦|恭喜|好耶|真棒|太赞|哇[，,！!]|耶[！!]|开心)/.test(t)
  ) {
    return "cheerful";
  }
  return "daily";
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

export const MAX_SAY = 90;
export const MAX_KEEP = 600;
export const MAX_WAKE_SAY = 85;
export const MAX_WAKE_DETAILS = 1200;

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

const OPENER = /^(好的|好嘞|收到|没问题|明白了?|了解了?)[，,！!。]\s*/;
const CLOSERS = [/还有(什么|其他|别的)[^。？]{0,12}吗？?$/, /随时(叫|找|喊|告诉)我[^。]{0,6}。?$/, /希望[^。]{0,12}(帮助|有用)。?$/];
const SENTENCE_END = "。！？!?";

/**
 * Drops an opening acknowledgement word and a closing service sentence. The
 * list is short on purpose: anything that could hit real content stays out.
 */
export function filterTalk(text: string): string {
  const original = text.trim();
  let t = original.replace(OPENER, "");
  for (let i = 0; i < 2; i++) {
    const body = t.trimEnd();
    let cut = -1;
    // The last sentence starts after the previous sentence end or line break.
    for (let k = body.length - 2; k >= 0; k--) {
      if (SENTENCE_END.includes(body[k]!) || body[k] === "\n") {
        cut = k;
        break;
      }
    }
    const last = body.slice(cut + 1).trim();
    const hit = CLOSERS.map((r) => r.exec(last)).find((m) => m !== null);
    if (!last || !hit) break;
    if (cut >= 0) {
      t = body.slice(0, cut + 1).trimEnd();
      continue;
    }
    // A single sentence: only a service clause after a comma goes ("改好了，希望对你有帮助。").
    const before = last.slice(0, hit.index).trimEnd();
    if (before.length > 1 && /[，,]$/.test(before)) t = `${before.slice(0, -1)}。`;
    break;
  }
  return t.trim() || original;
}

/** One spoken line: no markdown marks, no emoji, no line breaks. */
export function speakable(s: string): string {
  return oneLine(noEmoji(stripMd(s).replace(/^\s*[-•·]\s+/gm, "")));
}

/** Cuts at the last sentence end within `max` characters; the rest is returned, not dropped. */
export function cutAtSentence(s: string, max: number): [string, string] {
  const chars = Array.from(s);
  if (chars.length <= max) return [s, ""];
  const head = chars.slice(0, max);
  let at = -1;
  for (let i = head.length - 1; i > 0; i--) {
    if (SENTENCE_END.includes(head[i]!) || head[i] === "；" || head[i] === ";") {
      at = i;
      break;
    }
  }
  if (at < 0) {
    for (let i = head.length - 1; i > 0; i--) {
      if (head[i] === "，" || head[i] === ",") {
        at = i;
        break;
      }
    }
  }
  if (at < 0) return [`${head.join("")}…`, chars.slice(max).join("").trim()];
  return [chars.slice(0, at + 1).join("").trim(), chars.slice(at + 1).join("").trim()];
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
export function splitScript(raw: string, maxSay = MAX_SAY, maxKeep = MAX_KEEP): { say: string; keep: string } {
  const cleanRaw = extractVoiceMood(raw).text;
  let [line, notes] = atSeparator(cleanRaw);
  if (!line.trim() && notes.trim()) {
    const rest = notes.split("\n").filter((l) => l.trim());
    line = rest.shift() ?? "";
    notes = rest.join("\n");
  }
  const [say, over] = cutAtSentence(filterTalk(speakable(line)), maxSay);
  const keep = capBlock([over, notes].filter((x) => x.trim()).join("\n"), maxKeep);
  return { say, keep };
}

export type WakeVerdict = NoticeVerdict | "skip";

const VERDICTS: Record<string, WakeVerdict> = {
  // Completed & verified
  已跑通: "ok",
  跑通了: "ok",
  跑通: "ok",
  已通过: "ok",
  跑完了: "ok",
  完成了: "ok",
  全绿: "ok",
  成了: "ok",
  // Partial / caveats / missing verification
  部分完成: "partial",
  做了一半: "partial",
  待补验: "partial",
  差验证: "partial",
  未全过: "partial",
  // Ready for review / acceptance
  待验收: "review",
  等你验收: "review",
  待查收: "review",
  方案已出: "review",
  可验收: "review",
  // Ongoing milestone / progress
  阶段进展: "working",
  推进中: "working",
  进行中: "working",
  进展: "working",
  // Blocked / waiting for decision
  等你拍板: "decide",
  要你定: "decide",
  等你定: "decide",
  需确认: "decide",
  卡权限: "decide",
  等你: "decide",
  // Error / failed
  报错卡住: "failed",
  没跑成: "failed",
  报错: "failed",
  失败: "failed",
  挂了: "failed",
  没成: "failed",
  // Rate limit / quota / network
  限流停机: "quota",
  额度用完: "quota",
  限流: "quota",
  额度: "quota",
  断网: "quota",
  // Paused / stopped mid-way
  中途停下: "stopped",
  暂停: "stopped",
  中断: "stopped",
  停了: "stopped",
  // Quiet skip
  不用说: "skip",
  跳过: "skip",
};

const VERDICT_PATTERN = Object.keys(VERDICTS)
  .sort((a, b) => b.length - a.length)
  .join("|");
const VERDICT_LINE_RE = new RegExp(
  `^【?(${VERDICT_PATTERN})】?(?:$|[\\s\\p{P}\\p{S}]+([\\s\\S]*)|((?:哥哥|哥|你|我|这|那|刚|它|喂|哼|哎|呀)[\\s\\S]*))$`,
  "u",
);
const HIGHLIGHTS_LINE_RE = /^(?:[-*]\s*)?【?(?:要点|关键指标|指标|速览)】?[:：]\s*(.+)$/u;

function inferHighlightTone(seg: string): NoticeHighlight["tone"] {
  if (/(失败|报错|挂了|异常|未过|出错|红|阻塞|限流|用完|断网)/.test(seg)) return "error";
  if (/(待|未验|未跑|未运行|未测|尚未|缺|超时|部分|风险|注意|需确认|拍板|跳过)/.test(seg)) return "warn";
  if (/(通过|全绿|完成|跑通|0报错|无报错|已验|零报错)/.test(seg)) return "ok";
  return "info";
}

/** Parses `要点：改动 3个文件 | 测试 42/42通过` into compact scannable highlights. */
export function parseWakeHighlights(raw: string): NoticeHighlight[] {
  const out: NoticeHighlight[] = [];
  for (const part of raw.split(/[|｜;；]/)) {
    const clean = part.replace(/^[-*•·\s]+/, "").trim();
    if (!clean) continue;
    let label = "";
    let value = "";
    const colon = /^([^:：\s]{1,10})\s*[:：]\s*(.+)$/.exec(clean);
    if (colon) {
      label = colon[1]!.trim();
      value = colon[2]!.trim();
    } else {
      const spaced = /^([^\s]{1,6})\s+(.+)$/.exec(clean);
      if (spaced) {
        label = spaced[1]!.trim();
        value = spaced[2]!.trim();
      } else {
        label = "要点";
        value = clean;
      }
    }
    if (!value) continue;
    out.push({
      label: clip(label, 10).replace(/…$/, ""),
      value: clip(value, 24),
      tone: inferHighlightTone(clean),
    });
    if (out.length >= 4) break;
  }
  return out;
}

/** Splits at line-only `---`, or falls back to inline ` --- ` when a model collapses lines. */
function atWakeSeparator(raw: string): [string, string] {
  const lines = raw.replace(/\r/g, "").split("\n");
  const idx = lines.findIndex((l) => l.trim() === "---");
  if (idx >= 0) return [lines.slice(0, idx).join("\n"), lines.slice(idx + 1).join("\n")];
  const inline = raw.match(/\s+---+(?:\s+|$)/);
  if (!inline || inline.index === undefined) return [raw, ""];
  return [raw.slice(0, inline.index), raw.slice(inline.index + inline[0].length)];
}

/**
 * What the assistant reported after looking at a stopped agent:
 * verdict line, headline sentence, optional `要点：...`, `---`, structured details.
 * Tolerates collapsed headers like `结论 要你定 一句话 ... --- - ...` while mapping
 * unknown first lines to `stopped`.
 */
export function parseWake(raw: string): { verdict: WakeVerdict; say: string; details: string; highlights?: NoticeHighlight[] } {
  const [top, below] = atWakeSeparator(noEmoji(extractVoiceMood(raw).text));
  const rawLines = top
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (rawLines.length && /^【?结论】?[:：]?$/.test(rawLines[0]!)) rawLines.shift();

  let known: WakeVerdict | undefined;
  let sentenceLines = rawLines;
  if (rawLines.length) {
    const firstRaw = rawLines[0]!.replace(/^【?结论】?[:：\s]*/u, "");
    const m = VERDICT_LINE_RE.exec(firstRaw);
    if (m) {
      known = VERDICTS[m[1]!];
      const tail = (m[2] ?? m[3] ?? "").replace(/^[：:。，,\s]+/, "").trim();
      sentenceLines = tail ? [tail, ...rawLines.slice(1)] : rawLines.slice(1);
    }
  }
  while (sentenceLines.length && /^【?(一句话|摘要)】?[:：]?$/.test(sentenceLines[0]!)) {
    sentenceLines.shift();
  }

  const parsedHighlights: NoticeHighlight[] = [];
  const filteredSentenceLines: string[] = [];
  for (const line of sentenceLines) {
    const hm = HIGHLIGHTS_LINE_RE.exec(line);
    if (hm) {
      parsedHighlights.push(...parseWakeHighlights(hm[1]!));
    } else {
      filteredSentenceLines.push(line);
    }
  }

  const sentence = filteredSentenceLines
    .join(" ")
    .replace(/^(?:【?(一句话|摘要)】?[:：\s]*)+/u, "")
    .trim();
  const [say, over] = cutAtSentence(filterTalk(speakable(sentence)), MAX_WAKE_SAY);

  const belowLines: string[] = [];
  for (const rawLine of below.split("\n")) {
    const l = rawLine.trim();
    if (!l || /^【?细节】?[:：]?$/.test(l)) continue;
    const hm = HIGHLIGHTS_LINE_RE.exec(l);
    if (hm && !parsedHighlights.length) {
      parsedHighlights.push(...parseWakeHighlights(hm[1]!));
      continue;
    }
    belowLines.push(l);
  }
  const detailLines = [over, ...belowLines]
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 10);
  const highlights = parsedHighlights.slice(0, 4);
  return {
    verdict: known ?? "stopped",
    say,
    details: clip(detailLines.join("\n"), MAX_WAKE_DETAILS),
    ...(highlights.length ? { highlights } : {}),
  };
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

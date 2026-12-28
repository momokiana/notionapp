// A numerical cross-check on *selected citations*. Never search the user's
// turn for a time, choose a citation, compute a date, or infer permission.
type Moment = string | { in_minutes: number } | null;
type Comparison = "consistent" | "conflict" | "indeterminate";
type Clock = { kind: "clock"; hour: number; exact: boolean; minute?: number };
type Duration = { kind: "duration"; milliseconds: number };
type Measurement = Clock | (Duration & { scale: number });
export type TimeLiteral = Clock | Duration | { kind: "none" } | { kind: "mixed" };

const digits = "零一二三四五六七八九";
function parseNumber(text: string): number {
  if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text);
  if (text === "半") return 0.5;
  const decimal = text.replace(/[〇零一二两兩俩倆三四五六七八九]/gu, c =>
    String(c === "〇" ? 0 : "两兩俩倆".includes(c) ? 2 : digits.indexOf(c)));
  if (/^0?\d$/.test(decimal)) return Number(decimal);
  const tens = /^([1-9]?)十([1-9]?)$/.exec(decimal);
  return tens ? Number(tens[1] || 1) * 10 + Number(tens[2] || 0) : NaN;
}

// Keep the grammar local to a number and its unit. A separate measurement
// (e.g. a delay relative to a clock) needs Astra's interpretation.
const digit = "[\\d〇零一二两兩俩倆三四五六七八九十百千万萬]";
const numeral = digit + "+";
const partial = new RegExp(digit + "\\s*[-~/～〜–—,.，]\\s*$", "u");
const unit = "小时|小時|钟头|鐘頭|刻[钟鐘]?|分[钟鐘]?|秒[钟鐘]?|hours?\\b|hrs?\\b|minutes?\\b|mins?\\b|seconds?\\b|secs?\\b";
const measurement = new RegExp(
  "(?<!" + digit + ")(" + numeral + "(?:\\.\\d+)?|半)\\s*(?:" +
  "(?:[个個]\\s*)?(半)?(" + unit + ")(半(?![小钟鐘分秒刻]))?|" +
  ":(\\d+)|(?:[点點]|[时時](?=$|[\\s\\p{P}半]|" + numeral + "))\\s*" +
  "(半|" + numeral + "刻|" + numeral + ")?|[ap]\\.?m\\b)", "giu");

function read(match: RegExpExecArray): Measurement | undefined {
  const [, value, before, unit, after, colon, fragment] = match;
  const amount = parseNumber(value!);
  if (!Number.isFinite(amount)) return;
  if (unit) {
    const scale = /^[小钟鐘h]/iu.test(unit) ? 3_600_000 : unit.startsWith("刻") ? 900_000 :
      /^[分m]/iu.test(unit) ? 60_000 : 1_000;
    if (amount <= 0 || (before && after) || ((before || after) && !Number.isInteger(amount))) return;
    const milliseconds = Math.round((amount + (before || after ? 0.5 : 0)) * scale);
    if (milliseconds > 0 && Number.isSafeInteger(milliseconds)) return { kind: "duration", milliseconds, scale };
    return;
  }
  if (!Number.isInteger(amount) || amount > 23 || (colon && colon.length !== 2)) return;
  // A decimal duration such as 一点五小时 must not become a wall clock.
  if (fragment && /^(?:小[时時]|钟头|鐘頭)/u.test(match.input.slice(match.index + match[0].length))) return;
  const minute = colon ? Number(colon) : !fragment ? undefined : fragment === "半" ? 30 :
    fragment.endsWith("刻") ? 15 * parseNumber(fragment.slice(0, -1)) : parseNumber(fragment);
  if (minute === undefined || (Number.isInteger(minute) && minute < 60))
    return { kind: "clock", hour: amount, exact: amount === 0 || amount > 12, ...(minute !== undefined && { minute }) };
}

// Repeating or nesting a quotation must never weaken a known constraint.
// Keep the intersection, including the more precise hour and any minute.
function reconcile(values: Measurement[]): TimeLiteral {
  let found: Clock | Duration | undefined;
  for (const next of values) {
    if (!found) {
      found = next.kind === "clock" ? next : { kind: "duration", milliseconds: next.milliseconds };
    } else if (found.kind === "clock" && next.kind === "clock") {
      if (found.hour % 12 !== next.hour % 12 ||
          (found.exact && next.exact && found.hour !== next.hour) ||
          (found.minute !== undefined && next.minute !== undefined && found.minute !== next.minute))
        return { kind: "mixed" };
      if (next.exact) { found.exact = true; found.hour = next.hour; }
      if (next.minute !== undefined) found.minute = next.minute;
    } else if (found.kind !== "duration" || next.kind !== "duration" || found.milliseconds !== next.milliseconds)
      return { kind: "mixed" };
  }
  return found ?? { kind: "none" };
}

const normal = (text: string) =>
  text.replace(/[０-９：．]/gu, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0));

// Give the numeric cross-check and the excerpt boundary check the same
// units. A contiguous, descending duration has exactly one selectable
// span, even across spaces and when expressed in three different units.
function measurements(text: string) {
  const groups: { start: number; end: number; value?: Measurement }[] = [];
  for (const m of text.matchAll(measurement)) {
    const value = read(m), last = groups.at(-1), previous = last?.value;
    const end = m.index + m[0].trimEnd().length;
    if (last && previous?.kind === "duration" && value?.kind === "duration" &&
        !text.slice(last.end, m.index).trim() && value.scale < previous.scale &&
        value.milliseconds < previous.scale) {
      value.milliseconds += previous.milliseconds;
      last.value = value;
      last.end = end;
    } else groups.push({ start: m.index, end, value });
  }
  return groups;
}

/** A selected time can be copied out of a more narrowly scoped amendment.
 * Accept a complete measurement and its calendar qualifiers only. This
 * checks the shape of the quotation, never whether it was intended. */
export function timeExcerpt(raw: string, quote: string, spans: [number, number][] = [[0, raw.length]]) {
  if (!quote.trim() || quote.length > 64) return false;
  const text = normal(raw), groups = measurements(text);
  for (let at = raw.indexOf(quote); at !== -1; at = raw.indexOf(quote, at + 1)) {
    const end = at + quote.length;
    if (!spans.some(([from, to]) => from <= at && end <= to)) continue;
    const matches = groups.filter(m => m.start < end && m.end > at);
    const m = matches[0];
    if (matches.length !== 1 || !m?.value || m.start < at || m.end > end) continue;
    const before = text.slice(at, m.start).trim(), after = text.slice(m.end, end).trim();
    if (!/^(?:今[天日]|明[天日]|后天|後天)?\s*(?:凌晨|早上|清晨|上午|中午|下午|傍晚|晚上|今晚|明晚|明早)?$/u.test(before) ||
        !/^(?:分|整|钟|鐘|后|後|[ap]\.?m\.?)?$/iu.test(after)) continue;
    if (/(?:今[天日]|明[天日]|后天|後天|凌晨|早上|清晨|上午|中午|下午|傍晚|晚上|今晚|明晚|明早)\s*$/u.test(text.slice(0, at)) ||
        /^\s*(?::\d|[ap]\.?m\b|UTC\b|GMT\b|Z\b|[+-]\d\d:?\d\d)/iu.test(text.slice(end))) continue;
    return true;
  }
  return false;
}

/** A duration is an unsigned amount. It does not identify the time to shift,
 * a direction, a date, a day period or an instruction to proceed. */
export function timeLiteral(basis: readonly { authored: string }[]): TimeLiteral {
  const values: Measurement[] = [];
  for (const { authored } of basis) {
    // Normalize a private copy for comparison only. Exact quotes, offsets and
    // job versions remain untouched. Never convert another zone to local time.
    const text = normal(authored);
    if (/\b(?:UTC|GMT)\b|[+-]\d{2}:?\d{2}\b|:\d{2}(?:Z\b|:\d)/iu.test(text) ||
        /:\d{2}\s*[A-Z]{3,5}\b|\b[A-Z][a-z_]+\/[A-Z][A-Za-z_]+\b/u.test(text)) return { kind: "mixed" };
    let end = 0;
    for (const m of measurements(text)) {
      // Don't use just the tail of an unsupported decimal, range or fraction.
      if (!m.value || partial.test(text.slice(end, m.start))) return { kind: "mixed" };
      values.push(m.value);
      end = m.end;
    }
  }
  return reconcile(values);
}

/** Neither a match nor a lack of comparable numbers establishes intent.
 * Compare an explicit minute only when quoted. For 1..12 an hour without
 * a day period cannot distinguish the two halves of the day. */
export function compareTimeLiteral(at: Moment, basis: readonly { authored: string }[],
  timerEnd?: { hour: number; minute: number }): Comparison {
  if (at === null) return "indeterminate";
  const literal = timeLiteral(basis);
  if (literal.kind === "none" || literal.kind === "mixed") return "indeterminate";
  if (literal.kind === "duration") {
    if (typeof at === "string") return "indeterminate";
    return literal.milliseconds === Math.round(at.in_minutes * 60_000) ? "consistent" : "conflict";
  }
  const clock = typeof at === "string" ? { hour: Number(at.slice(11, 13)), minute: Number(at.slice(14, 16)) } : timerEnd;
  if (!clock) return "indeterminate";
  const { hour, minute } = clock;
  const sameHour = literal.exact ? literal.hour === hour : literal.hour % 12 === hour % 12;
  return sameHour && (literal.minute === undefined || literal.minute === minute) ? "consistent" : "conflict";
}

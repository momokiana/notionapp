import { ChoiceRequired } from "./tool-choice.ts";

/** A list has one body. A visible enumeration can be quoted by position,
 * free prose by exact words. No private annotation can reorder a sentence,
 * fuse two choices, skip a line, or extract a phrase within a choice. */
type Range = [number, number];

/** Ordinals belong to complete, visible options, never to the wording
 * alone. Two identical options can have distinct origins. */
export function optionAt(options: Range[] | undefined, start: number, end: number) {
  const index = options?.findIndex(([a, b]) => a === start && b === end) ?? -1;
  return index < 0 ? undefined : index + 1;
}

/** A quote identifies a span only if its location is unambiguous. Count
 * overlapping matches too. The model selects a position, not an offset in
 * UTF-16 or an unverified claim to be a particular numbered option. */
export function quoteStart(text: string, visible: string[], quote: string, occurrence?: number, options?: Range[]) {
  const unread = "请先用 search_conversation 按 id 查出本轮可见的助理原文。";
  if (!quote || !visible.some(piece => piece.includes(quote))) throw new Error(unread);
  const starts: number[] = [];
  for (let i = text.indexOf(quote); i !== -1; i = text.indexOf(quote, i + 1)) starts.push(i);
  if (!starts.length || (starts.length > 1 && !visible.includes(text))) throw new Error(unread);
  const selected = occurrence ?? (starts.length === 1 ? 1 : undefined);
  if (selected && starts[selected - 1] !== undefined) return starts[selected - 1]!;
  throw new ChoiceRequired("请核对原文中的引用位置。", {
    code: "conversation_occurrence_required",
    instruction: "按原文核对 quote 从左到右第几次出现（含重叠），从 1 起填 occurrence。完整选项也可只填 index。",
    count: starts.length,
    candidates: starts.slice(0, 12).map((start, i) => ({
      occurrence: i + 1, index: optionAt(options, start, start + quote.length),
    })),
  });
}

const marker = /^(?:(\d{1,3})(?:[.．](?!\d)|[、)）])|([-*•])(?=\s|$))\s*(.*)$/u;

export function presentationRanges(text: string): Range[] | undefined {
  const ranges: Range[] = [];
  let offset = 0, bullet: string | undefined;
  let ended = false;
  for (const line of text.split("\n")) {
    const body = line.trim();
    const match = marker.exec(body);
    if (match) {
      const [, number, point, content] = match;
      if (ended || !content || content.length > 2000 || ranges.length === 12 ||
          (ranges.length && point !== bullet) ||
          (number && number !== String(ranges.length + 1))) return;
      bullet = point;
      const end = offset + line.trimEnd().length;
      ranges.push([end - content.length, end]);
    } else if (body && ranges.length) ended = true;
    offset += line.length + 1;
  }
  if (ranges.length >= 2) return ranges;
}

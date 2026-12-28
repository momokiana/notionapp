import { materialQuote } from "./tool-material.ts";
import { citedOutside } from "./work-citations.ts";

type Area = "execution" | "work";
type Empty = () => boolean;
const label: Record<Area, string> = {
  execution: "本机代发和生活记录",
  work: "委托",
};

const words = new Intl.Segmenter("zh", { granularity: "word" });
const normalize = (s: string) => s.normalize("NFKC").toLowerCase().trim();

/** Negative evidence only. A partial hit must not hide a conflicting
 * qualification in the owner's wording. Compare whole words at identical
 * positions, with matching text on both sides of the substituted word.
 * There is no preferred match, entity inference, synonym or similarity
 * score. A match cannot identify the intended record or authorize a write. */
export function conflictingTitle(raw: string, title: string, topic: string) {
  const name = normalize(title), term = normalize(topic);
  if (!term || term === name) return false;
  const address = [...words.segment(name)];
  if (address.length < 3 || !address[0]!.isWordLike || !address.at(-1)!.isWordLike) return false;
  const text = normalize(raw);
  if (text.includes(name) && name.includes(term)) return false;
  const input = [...words.segment(text)];
  for (let start = 0, end = address.length - 1; end < input.length; start++, end++) {
    if (input[start]!.segment !== address[0]!.segment || input[end]!.segment !== address.at(-1)!.segment) continue;
    let different = 0;
    for (let i = 1; i < address.length - 1 && different <= 1; i++) {
      const a = address[i]!, b = input[start + i]!;
      if (a.segment !== b.segment) different += a.isWordLike && b.isWordLike ? 1 : 2;
    }
    if (different !== 1) continue;
    const phrase = text.slice(input[start]!.index, input[end]!.index + input[end]!.segment.length);
    if (phrase.includes(term) || term.includes(phrase)) return true;
  }
  return false;
}

/** A negative lookup describes the particular index and literal words
 * actually checked. It is never proof that an action did not happen. */
export class SearchCoverage {
  private readonly misses = new Map<string, Map<Area, Empty>>();
  private readonly raw: string;
  constructor(raw: string) { this.raw = raw; }

  observe(area: Area, { query, offset = 0 }: Record<string, unknown>, hit: boolean, stillEmpty: Empty) {
    if (typeof query !== "string" || !query.trim() || query.length > 120 || !this.raw.includes(query)) return;
    if (hit) this.misses.get(query)?.delete(area);
    else if (offset === 0) {
      const searches = this.misses.get(query) ?? new Map<Area, Empty>();
      searches.set(area, stillEmpty);
      this.misses.set(query, searches);
    }
  }

  explain(terms: ReadonlySet<string>) {
    const unresolved = [...terms];
    return unresolved.map(term => {
      const result = materialQuote(term) + "未核实。";
      const checks = new Map<Area, string[]>();
      for (const [query, areas] of this.misses) {
        if (query !== term && (!term.includes(query) || citedOutside(this.raw, query, [term]) ||
          unresolved.some(other => other !== term && other.includes(query)))) continue;
        for (const [area, empty] of areas) {
          if (empty()) checks.set(area, [...checks.get(area) ?? [], query]);
        }
      }
      if (!checks.size) return result;
      const grouped = new Map<string, string[]>();
      for (const [area, queries] of checks) {
        const by = queries.includes(term) ? "原词" : queries.map(q => materialQuote(q)).join("、");
        grouped.set(by, [...grouped.get(by) ?? [], label[area]]);
      }
      const ranges = [...grouped].map(([by, names]) => "按" + by + "查了" + names.join("、"));
      return result + ranges.join("，") + "，在可查范围内没找到匹配项。";
    });
  }
}

import { presentationRanges } from "./conversation-choices.ts";

/** Only the identity of a publication is durable. The text a given
 * generation could actually see belongs to that generation alone. */
type Publication = { origin: string; version: string };
export type Source = Publication & { fingerprint: string };
export type CorrectionLink = { reply: string; version: string; parents: Publication[] };
export type Disclosure = {
  source: Source;
  text: Set<string>;
  count: number;
  selected?: boolean;
};

// These links exist for the owner's "mark wrong" action. A targeted read
// keeps its source even through a paraphrase. For ambient history, carry
// forward whole quotations and options copied into the new publication.
// Access is checked against the full grant snapshot, including for
// paraphrases. The model never has to prove where a response came from.
const body = (s: string) => s.normalize("NFKC").replace(/[\s\p{P}\p{Cf}]/gu, "");

function copied(text: string, answer: string) {
  const parts = [text];
  for (const quote of text.matchAll(/[“「『"]([^”」』"]+)[”」』"]/gu)) parts.push(quote[1]!);
  for (const [start, end] of presentationRanges(text) ?? []) parts.push(text.slice(start, end));
  return parts.some(part => {
    const fragment = body(part);
    return fragment && (answer === fragment || ([...fragment].length > 1 && answer.includes(fragment)));
  });
}

export function derivation(seen: ReadonlyMap<string, Disclosure> | undefined, text: string) {
  const sources = new Map<string, Source>();
  const answer = body(text);
  for (const row of seen?.values() ?? []) {
    if (row.selected || [...row.text].some(piece => copied(piece, answer))) sources.set(row.source.origin, row.source);
  }
  return [...sources.values()];
}

/** After the model loses access only the local correction relation may
 * remain. No wording, prompts, fingerprints, grants or device directory. */
export function detach(row: Partial<CorrectionLink>): CorrectionLink[] {
  if (!row.reply || !row.version || !row.parents?.length) return [];
  return [{ reply: row.reply, version: row.version, parents: row.parents.map(({ origin, version }) => ({ origin, version })) }];
}

/** A correction follows the recorded edges downwards, never to a sibling
 * or a parent. Revoking scopes in different orders may reorder these edges. */
export function affectedVersions(source: Publication, links: Partial<CorrectionLink>[], live: ReadonlyMap<string, string>) {
  const children = new Map<string, { from: string; reply: string; version: string }[]>();
  for (const { reply, version, parents } of links) {
    if (!reply || !version || live.get(reply) !== version || !parents) continue;
    for (const parent of parents) {
      const targets = children.get(parent.origin) ?? [];
      targets.push({ from: parent.version, reply, version });
      children.set(parent.origin, targets);
    }
  }
  const versions = new Map([[source.origin, source.version]]);
  for (const [id, version] of versions) {
    for (const child of children.get(id) ?? []) {
      if (child.from === version && !versions.has(child.reply)) versions.set(child.reply, child.version);
    }
  }
  return versions;
}

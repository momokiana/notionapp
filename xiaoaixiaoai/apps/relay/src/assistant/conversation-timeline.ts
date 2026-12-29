import type { AssistantItem, BriefSource, Notice, RuntimeObservation, AgentStatus } from "@xiaoaixiaoai/protocol";
import type { DeliveryFact } from "./execution-facts.ts";
import { isCredential } from "./memory.ts";

type Pointer = Pick<BriefSource, "agent" | "event" | "at"> & {
  statusThen?: AgentStatus;
  observedThen?: RuntimeObservation;
};
/** A tool read is a clue for a follow-up, never a user-visible citation. */
export type Consultation = Pick<BriefSource, "agent" | "session"> & {
  observedThen?: RuntimeObservation;
  statusThen?: AgentStatus;
};
export type TimelineRow = {
  id: string; ts: number; role: "user" | "assistant"; text: string; excerpt?: boolean; options?: string[];
  optionCount?: number; quotationOf?: string; originalIndex?: number;
  use?: "recall" | "options" | "context";
  purpose?: NonNullable<AssistantItem["dialogue"]>["purpose"];
  kind?: "notice" | "report" | "clarification" | "receipt" | "card" | "quotation";
  title?: string; stage?: string; sources?: Pointer[];
  consulted?: Omit<Consultation, "session">[];
  target?: string; state?: string;
  cards?: string[]; appointments?: string[];
  /** Only a pointer from a scope-checked exchange. Re-read the handoff for facts. */
  supervisionId?: string;
};

/** Only pointers to visible records. Full originals, drafts, execution
 * receipts and work conditions belong to their scoped read tools. */
export type PublicationLinks = {
  kind: "report" | "clarification" | "receipt";
  cards: string[];
  appointments: string[];
};
export type TimelineAccess = {
  versions: ReadonlyMap<string, number>;
  missing?: (agent: string, version: number, noticeSession?: string) => boolean;
  session?: (agent: string) => string | undefined;
  card?: (item: AssistantItem) => DeliveryFact | undefined;
};

function pointers(item: AssistantItem, access: TimelineAccess, notice?: Notice) {
  const grants = notice?.grantVersions ?? [];
  const admitted = (agent: string, session: string) => !!session && access.versions.has(agent) &&
    access.session?.(agent) === session && (!notice || grants.some(g => g.agent === agent && g.session === session));
  if (grants.some(g => !admitted(g.agent, g.session) || access.versions.get(g.agent) !== g.version)) return;
  if (notice?.agent && !admitted(notice.agent, notice.agentSessionKey ?? "")) return;
  const sources: Pointer[] = [];
  for (const { agent, session, event, at } of item.sources ?? []) {
    if (!admitted(agent, session)) return;
    sources.push({ agent, event, at });
  }
  for (const { agent, session } of grants) {
    const then = notice?.observations?.find(o => o.agent === agent && o.session === session);
    let source = sources.find(s => s.agent === agent);
    if (!source) {
      source = { agent, event: agent === notice?.agent ? notice.eventId : undefined };
      sources.push(source);
    }
    if (then) { source.statusThen = then.status; source.observedThen = then.observation; }
  }
  return sources;
}

function noticeRow(item: AssistantItem, access: TimelineAccess): TimelineRow | undefined {
  const n = item.notice;
  // Shared notices carry their publication grants even on pre-upgrade
  // transcripts. A private runtime alert or unscoped ledger line never does.
  if (!n || n.runtimeTask || item.memoryOnly || item.error || n.ts !== item.ts ||
      n.agentSessionKey !== item.agentSessionKey || !item.text.trim() ||
      item.text !== [n.body, n.details].filter(Boolean).join("\n") ||
      isCredential(item.text) || isCredential(n.title) ||
      (!n.grantVersions?.length && (n.agent || n.service || n.kind !== "reminder" || !n.affairId))) return;
  const sources = pointers(item, access, n);
  if (!sources) {
    // A short disconnect leaves an opaque place in the timeline. Never
    // reveal the title, quoted text, agent or event while it is unreadable.
    const grants = n.grantVersions;
    if (!grants?.length || !grants.every(g => (access.versions.get(g.agent) === g.version &&
        access.session?.(g.agent) === g.session) || access.missing?.(g.agent, g.version, g.session)) ||
        !grants.some(g => access.missing?.(g.agent, g.version, g.session))) return;
    return { id: item.id, ts: item.ts, role: "assistant", kind: "notice", use: "context",
      text: "这条通知的来源当前不在会话目录，无法核实最新进展。" };
  }
  return { id: item.id, ts: item.ts, role: "assistant", kind: "notice", use: "recall",
    text: item.text, title: n.title, stage: n.stage, target: n.affairId, sources };
}

/** The retained transcript determines order, identity and eviction. An
 * exchange index can admit a passage but cannot reorder intervening rows. */
export function timeline(items: readonly AssistantItem[], current: AssistantItem,
  admitted: readonly TimelineRow[], hidden: ReadonlySet<string>, access: TimelineAccess) {
  const byId = new Map(admitted.map(row => [row.id, row]));
  const rows: TimelineRow[] = [];
  for (const item of items) {
    if (item.id === current.id) break;
    if (hidden.has(item.id)) continue;
    if (item.role === "notice") {
      const row = noticeRow(item, access);
      if (row) rows.push(row);
    } else if (item.action) {
      const fact = access.card?.(item);
      if (!fact || isCredential(fact.recipient)) continue;
      rows.push({ id: item.id, ts: item.ts, role: "assistant", kind: "card", use: "context",
        text: fact.recipient, state: fact.state, target: fact.target });
    } else {
      const row = byId.get(item.id);
      if (!row) continue;
      if (row.kind === "quotation") {
        const origin = rows.find(r => r.id === row.quotationOf);
        if (origin?.use === "recall" && origin.kind && origin.text.includes(row.text))
          rows.push({ ...row, sources: origin.sources });
        continue;
      }
      if (!item.sources?.length || row.cards?.length || row.use === "context") rows.push(row);
      else {
        const sources = pointers(item, access);
        if (sources) rows.push({ ...row, sources });
      }
    }
  }
  return rows;
}

export function matchesTimeline(row: TimelineRow, needle: string) {
  return [row.text, row.title, row.stage].some(value => value?.toLowerCase().includes(needle));
}

/** Both recent context and history lookups use the same bounded page.
 * Recent views leave embedded originals for an explicit lookup. */
export function timelinePage(matches: readonly TimelineRow[], limit: number, budget: number, query?: string) {
  const rows: TimelineRow[] = [];
  for (let i = matches.length - 1; i >= 0 && rows.length < limit; i--) {
    let row = matches[i]!;
    if (query === undefined && row.kind === "report" && row.sources?.some(s => s.event))
      row = { ...row, text: "当时引用了原会话消息，按 id 回查历史摘录", use: "context", excerpt: true };
    if (query === undefined && row.options) row = { ...row, options: undefined };
    const size = JSON.stringify(row).length;
    if (size > budget) {
      if (rows.length) break;
      // Keep the match in view without presenting a partial list as options.
      const start = Math.max(0, row.text.toLowerCase().indexOf(query ?? "") - 1000);
      row = { ...row, text: row.text.slice(start, start + 4000), excerpt: true, options: undefined, optionCount: undefined };
    }
    rows.unshift(row);
    budget -= size;
  }
  return rows;
}

import { createHash } from "node:crypto";
import { conversationHead, isRuntimeRequestId, latestAgentTurn, type AssistantItem, type ImageSource, type RpcResult } from "@xiaoaixiaoai/protocol";
import type { ActionCards } from "./action-cards.ts";
import { referencedOutput } from "./image-scope.ts";
import { authoredOverlap, matchesOverlap, type AuthoredOverlap } from "./authored-text.ts";
import { isCredential } from "./memory.ts";
import type { Store } from "../store.ts";
import type { CompletionGoal } from "./personal-schedule.ts";

interface Ports {
  store: Pick<Store, "getSetting" | "putSetting">;
  items: () => readonly AssistantItem[];
  cards: Pick<ActionCards, "reviewDraft" | "paused" | "forViewer">;
}

/** Content is validated as data, never as an instruction to the assistant.
 * Keep all caller-provided whitespace, punctuation, constraints and line breaks. */
export function checkBody(body: unknown, limit = 4000): asserts body is string {
  if (typeof body !== "string" || !body.trim() || body.length > limit ||
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(body))
    throw new Error("正文为空、过长或包含控制字符，请核对。");
  if (isCredential(body)) throw new Error("内容可能包含凭据，请去掉敏感值。");
}

type Input = { owner: string; order: number; release?: (() => void)[] };
type Clues = { active?: AuthoredOverlap; earlier: AuthoredOverlap[] };
type Retired = { keys: string[]; rejectedAt?: number; controlOnly?: true };
type Proof = {
  version: string; anchor: string; priorApprovals?: "invalidated";
  history?: { clues: Clues; fingerprint: string };
  retired?: { evidence: Retired; fingerprint: string };
};
type Goal = { action: string; value: CompletionGoal };
type Source = { owner: string; referenced: boolean; proof?: Proof; goal?: Goal };
const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");

// A host may edit the latest question or answer without changing its ID.
// Compare the complete original exchange, never retain a second copy of it.
export function draftAnchor(page: RpcResult<"session.events">, image?: ImageSource) {
  const file = image && referencedOutput(page.events, image);
  if (image && !file) return;
  const id = conversationHead(page.events);
  if (id === null) return !page.more ? digest([page.sessionKey, null]) : undefined;
  const { asked, reply } = latestAgentTurn(page.events);
  if (!id.trim() || id !== (reply ?? asked)?.id) return;
  for (const event of [asked, reply]) if (event && (event.partial || event.truncated ||
      event.session !== page.sessionKey || page.events.filter(e => e.id === event.id).length !== 1)) return;
  const line = (event: typeof asked | typeof reply) => event && [event.kind, event.id, event.turnId, event.text];
  return digest([page.sessionKey, line(asked), line(reply), ...(file ? [file] : [])]);
}

function version(it: AssistantItem) {
  const { state: _state, result: _result, held: _held, ...body } = it.action!;
  return digest([it.id, it.agentSessionKey, body, ...(it.imageSources ?? [])]);
}

// A receipt updates status and may add event IDs. The issued recipient,
// request, terms and text must still be identical. This read-only binding
// never participates in the stricter draftProof used by confirmation.
function historyFingerprint(owner: string, it: AssistantItem, proof: Proof, evidence: Clues | Retired) {
  const { state, result, held, delivery, doneAt, ...issued } = it.action!;
  return digest([owner, it.id, it.agentSessionKey, issued, delivery?.requestId, proof.version, proof.anchor, evidence]);
}

function cluesOf(owner: string, it: AssistantItem, proof: Proof) {
  const h = proof.history;
  if (h && h.fingerprint === historyFingerprint(owner, it, proof, h.clues)) return h.clues;
}

function retiredOf(owner: string, it: AssistantItem, proof: Proof) {
  const r = proof.retired;
  if (r && r.fingerprint === historyFingerprint(owner, it, proof, r.evidence)) return r.evidence;
}

function bindRetired(owner: string, it: AssistantItem, proof: Proof, evidence: Retired) {
  proof.retired = { evidence, fingerprint: historyFingerprint(owner, it, proof, evidence) };
}

function sameRecipient(before: AssistantItem, next: AssistantItem) {
  const a = before.action!, b = next.action!;
  return a.kind === "send" && b.kind === "send" && a.agent === b.agent && a.device === b.device &&
    a.grantVersion === b.grantVersion && before.agentSessionKey === next.agentSessionKey &&
    a.replyToEventId === b.replyToEventId && a.after === b.after && !!a.origin && !!b.origin &&
    digest(a.origin) === digest(b.origin);
}

/** Identities are bound at foreground admission, never read out of a proposal.
 * Every delegated turn briefly fences its speaker's pending confirmations.
 * A tap already awaiting the original window can never be replayed afterwards. */
export class DraftControls {
  private readonly ports: Ports;
  private readonly inputs = new WeakMap<AssistantItem, Input>();
  // A turn can issue more than one version. Cover replacements before the
  // card is broadcast, including turns already waiting in the foreground queue.
  private readonly reviewing = new Set<Input>();
  private readonly sources = new Map<string, Source>();
  private readonly composing = new Map<symbol, Input>();
  private readonly latest = new Map<string, number>();
  private sequence = 0;

  constructor(ports: Ports) {
    this.ports = ports;
    const live = new Set(ports.items().filter(i => i.action?.kind === "send").map(i => i.id));
    for (const [card, owner, referenced, proof, goal] of ports.store.getSetting<[string,string,boolean,Proof?,Goal?][]>("assistantCardOrigins") ?? []) {
      if (!live.has(card)) continue;
      this.sources.set(card, { owner, referenced, proof, goal });
    }
  }

  // Provenance lets the authenticated origin look up a receipt after a
  // restart. It cannot restore a confirmation or an in-process body seal.
  private persist() {
    this.ports.store.putSetting("assistantCardOrigins",
      [...this.sources].map(([id, source]) => [id, source.owner, source.referenced, source.proof, source.goal]));
  }

  recordDraft(it: AssistantItem, anchor: string | undefined, referenced: boolean, completionGoal?: CompletionGoal,
    question?: AssistantItem) {
    const source = this.sources.get(it.id);
    if (!source || !(it.action?.state === "pending" || it.action?.state === "cancelled"))
      throw new Error("缺少这份草稿的原始请求。");
    // Observe the actual same-card replacement before publication. A hold
    // rotates its control id but does not issue a fresh approval. Neither a
    // recipient match nor the spelling of an id establishes this relation.
    const before = source.proof && this.ports.items().find(i => i.id === it.id);
    const prior = before?.action && sameRecipient(before, it) && this.proofFor(before);
    const issued = it.action.state === "pending" && before?.action?.id !== it.action.id &&
      before?.action?.delivery?.requestId !== it.action.delivery?.requestId;
    const replaced = prior && prior.anchor === anchor && (issued || prior.priorApprovals === "invalidated");
    const goal = completionGoal ?? source.goal?.value;
    const updated: Source = {
      owner: source.owner, referenced: source.referenced || referenced,
      proof: anchor ? { version: version(it), anchor, ...(replaced && { priorApprovals: "invalidated" }) } : undefined,
      goal: (it.action.state === "pending" || it.action.held) && it.action.onCompletion && goal
        ? { action: it.action.id, value: goal } : undefined,
    };
    // Keep only equality witnesses for actual controls. A pause invalidates
    // the visible approval too, but its own control and unpublished renewals
    // were never confirmation buttons. None of these hashes can start a send.
    const retired = before && prior && prior.anchor === anchor ? retiredOf(source.owner, before, prior) : undefined;
    if (updated.proof && before?.action && prior && prior.anchor === anchor) {
      const keys = retired?.keys.slice() ?? [];
      if (before.action.id !== it.action.id && !before.action.held && !retired?.controlOnly &&
          this.ports.cards.forViewer(before).action?.id === before.action.id)
        keys.push(digest(before.action.id));
      // held is cleared on expiry. Its pause/cancel handle still never
      // becomes evidence of a prior confirmation button after renewal.
      if (keys.length) bindRetired(source.owner, it, updated.proof, {
        keys, rejectedAt: retired?.rejectedAt, ...(it.action.held && { controlOnly: true }),
      });
    }
    if (updated.proof && !updated.referenced && it.action.text) {
      const previous = before && prior && prior.anchor === anchor ? cluesOf(source.owner, before, prior) : undefined;
      const changed = before?.action?.text !== it.action.text;
      let active = previous?.active;
      if (changed) active = question && this.owner(question) === source.owner
        ? authoredOverlap(question, it.action.text) : undefined;
      const earlier = (previous?.earlier ?? []).filter(ref => this.ports.items().some(i => i.id === ref.item));
      if (issued && changed && previous?.active) earlier.push(previous.active);
      if (active || earlier.length) {
        const clues = { active, earlier };
        updated.proof.history = { clues, fingerprint: historyFingerprint(source.owner, it, updated.proof, clues) };
      }
    }
    this.sources.set(it.id, updated);
    this.persist();
    for (const input of this.reviewing)
      if (input.owner === source.owner) this.review(input, it);
    // Only an unpublished restoration may return to the original paused
    // or expired version. A later edit, cancellation or clear always wins.
    return () => {
      if (this.sources.get(it.id) !== updated || !this.ports.items().includes(it))
        throw new Error("草稿已变化，不能恢复旧版本。");
      // Rolling back an unpublished renewal cannot undo a real rejection
      // for an even earlier version of the visible card.
      const rejectedAt = updated.proof && retiredOf(source.owner, it, updated.proof)?.rejectedAt;
      if (retired && before && prior && rejectedAt !== undefined && rejectedAt !== retired.rejectedAt)
        bindRetired(source.owner, before, prior, { ...retired, rejectedAt });
      this.sources.set(it.id, source);
      this.persist();
    };
  }

  // A rewrite, hold or renewal issues a new action id. Only the exact
  // current draft can supply private terms when a receipt is reserved.
  completionFor(actionId: string) {
    for (const { goal } of this.sources.values()) if (goal?.action === actionId) return goal.value;
  }

  /** Once submitted the durable follow owns the goal. Never erase a
   * restorable draft or a running request before its reservation exists. */
  retireGoal(it: AssistantItem) {
    const action = it.action;
    if (!action || action.held || !["done", "failed", "cancelled"].includes(action.state)) return;
    const source = this.sources.get(it.id);
    if (!source?.goal) return;
    delete source.goal;
    this.persist();
  }

  private proofFor(it: AssistantItem) {
    const proof = this.sources.get(it.id)?.proof;
    if (proof?.anchor && it.action && proof.version === version(it)) return proof;
  }

  draftProof(it: AssistantItem) { return this.proofFor(it)?.anchor; }

  // Read-only evidence. No previous body, action id or request id is retained.
  priorApprovals(it: AssistantItem) {
    if (this.sources.get(it.id)?.proof?.priorApprovals === "invalidated") return this.proofFor(it)?.priorApprovals;
  }

  // Only an authenticated confirmation attempt can add this observation.
  // Looking up a former version, editing or cancelling is not a tap.
  rejectSuperseded(owner: string, actionId: string, at: number, authorized: (it: AssistantItem) => boolean) {
    const key = digest(actionId);
    for (const it of this.ports.items()) {
      const proof = this.sources.get(it.id)?.proof;
      if (!proof?.retired || !this.belongsTo(owner, it) || !proof.retired.evidence.keys.includes(key) ||
          this.ports.cards.forViewer(it).action?.id === actionId || !authorized(it)) continue;
      const prior = retiredOf(owner, it, proof);
      if (!prior) continue;
      bindRetired(owner, it, proof, { ...prior, rejectedAt: at });
      this.persist();
      return true;
    }
    return false;
  }

  rejectedApprovalAt(owner: string, it: AssistantItem) {
    const proof = this.sources.get(it.id)?.proof;
    if (proof?.retired && this.belongsTo(owner, it)) return retiredOf(owner, it, proof)?.rejectedAt;
  }

  /** Match only the owner's current words. Never return old material.
   * A terminal cancellation still has the original sealed body locally. */
  historicalMatch(owner: string, it: AssistantItem, term: string) {
    const source = this.sources.get(it.id), a = it.action;
    if (!source?.proof || source.referenced || !this.belongsTo(owner, it) || !a?.text ||
        !isRuntimeRequestId(a.delivery?.requestId) || !term.trim() || isCredential(term) || isCredential(a.text)) return;
    if (["pending", "expired", "cancelled"].includes(a.state) && !this.proofFor(it)) return;
    if (a.state === "cancelled" && !a.held && a.doneAt === undefined && a.delivery?.status === "unknown" &&
        a.text.includes(term)) return "cancelled" as const;
    if (source.proof.priorApprovals !== "invalidated") return;
    const history = cluesOf(owner, it, source.proof);
    if (history?.earlier.some(ref => matchesOverlap(ref, this.ports.items(), term))) return "replaced" as const;
  }

  referenced(id: string) { return this.sources.get(id)?.referenced === true; }

  clear() {
    this.reviewing.clear();
    this.composing.clear();
    this.sources.clear();
    this.persist();
    this.latest.clear();
  }

  owner(question: AssistantItem) {
    return this.ports.items().includes(question) ? this.inputs.get(question)?.owner : undefined;
  }

  current(question: AssistantItem) {
    const entry = this.inputs.get(question);
    return !!entry && entry.order === this.latest.get(entry.owner) && this.ports.items().includes(question);
  }

  // Ownership follows the stable card across edits and delivery updates.
  // A legacy card lacking an admission record is never adopted.
  belongsTo(owner: string, it: AssistantItem) {
    return this.sources.get(it.id)?.owner === owner && it.action?.kind === "send" && !it.action.supervisionId;
  }

  owned(owner: string) {
    return this.ports.items().filter(it => this.belongsTo(owner, it) &&
      (it.action?.state === "pending" || this.ports.cards.paused(it)));
  }

  async manual(owner: string, build: (token: symbol) => Promise<AssistantItem>) {
    const token = Symbol();
    this.composing.set(token, { owner, order: ++this.sequence });
    try {
      return await build(token);
    } finally {
      this.composing.delete(token);
    }
  }

  claimDraft(source: AssistantItem | symbol, card: string, agent?: string) {
    const items = this.ports.items();
    const input = typeof source === "symbol" ? this.composing.get(source) : items.includes(source) && this.inputs.get(source);
    if (!input || !input.owner || !agent || input.order < (this.latest.get(input.owner) ?? 0))
      throw new Error("已经收到新的要求，没再生成待发草稿。");
    const live = new Set(items.map(it => it.id));
    for (const id of this.sources.keys()) if (!live.has(id)) this.sources.delete(id);
    this.sources.set(card, { owner: input.owner, referenced: false });
    return (prior: string) => this.sources.get(prior)?.owner === input.owner;
  }

  receive(question: AssistantItem, owner: string, transcript = false) {
    if (question.role !== "user" || this.inputs.has(question)) return;
    this.inputs.set(question, { owner, order: ++this.sequence });
    if (!transcript) this.begin(question);
  }

  begin(question: AssistantItem) {
    const input = this.inputs.get(question);
    if (!input || input.release) return;
    this.startReview(input);
  }

  // The speaker can retract a send before the recognizer returns any
  // words. Keep taps fenced through that interval, even on a failed ASR.
  listen(owner: string) {
    const input = { owner, order: ++this.sequence };
    this.startReview(input);
    return () => this.endReview(input);
  }

  private startReview(input: Input) {
    this.latest.set(input.owner, Math.max(input.order, this.latest.get(input.owner) ?? 0));
    input.release = [];
    this.reviewing.add(input);
    for (const item of this.owned(input.owner)) this.review(input, item);
  }

  reviewer(question: AssistantItem) {
    const input = this.inputs.get(question);
    if (!input || !this.current(question) || !this.reviewing.has(input))
      throw new Error("已收到新的要求，旧消息不再发送。");
    return input;
  }

  private review(input: Input, item: AssistantItem) {
    const release = this.ports.cards.reviewDraft(item, input);
    if (release) input.release?.push(release);
  }

  /** A restored body may be the starting point of a rewrite. Hold approval
   * until the turn has observed this exact result and ended successfully.
   * Interruptions have no acknowledgement and cannot expose the old body. */
  restoration(question: AssistantItem, settle: (accepted: boolean) => void) {
    const input = this.inputs.get(question);
    if (!input?.release || !this.current(question)) {
      settle(false);
      throw new Error("已收到新的要求，旧草稿未恢复。");
    }
    let observed = false;
    input.release.unshift(() => settle(observed && this.current(question)));
    return () => { observed = true; };
  }

  finish(question: AssistantItem) {
    const input = this.inputs.get(question);
    if (!input) return;
    this.endReview(input);
    this.inputs.delete(question);
  }

  private endReview(input: Input) {
    this.reviewing.delete(input);
    for (const release of input.release ?? []) release();
  }
}

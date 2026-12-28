import type { AssistantItem } from "@xiaoaixiaoai/protocol";
import type { Store } from "../store.ts";
import type { AssistantHost } from "./assistant-ports.ts";
import { newId } from "./assistant-format.ts";

const MAX_ITEMS = 400;

interface Ports {
  store: Pick<Store, "listAssistantItems" | "clearAssistantItems" | "putAssistantItem" | "pruneAssistantItems" | "replaceAssistantItems">;
  host: Pick<AssistantHost, "toViewers">;
}

export class AssistantThread {
  private readonly ports: Ports;
  constructor(ports: Ports) {
    this.ports = ports;
    this.items = ports.store.listAssistantItems<AssistantItem>(MAX_ITEMS);
  }

  // Foreground text, local voice and delegated call requests share one
  // ordering. A failed task must not block the next request.
  private lifetime = new AbortController();
  get signal() {
    return this.lifetime.signal;
  }
  stop() {
    this.lifetime.abort();
    this.turns.clear();
  }

  // Each authenticated device owns its own interruption fence. Receiving
  // another instruction interrupts a transport even if it ignores abort.
  private readonly turns = new Map<string, { id: string; question?: AssistantItem; controller: AbortController }>();

  private replace(owner: string, question?: AssistantItem) {
    const previous = this.turns.get(owner);
    const turn = { id: question?.id ?? newId("v"), question, controller: new AbortController() };
    this.turns.set(owner, turn);
    previous?.controller.abort();
    return turn;
  }
  receive(owner: string, question: AssistantItem) {
    this.replace(owner, question);
  }
  // Reserve the speaker's place at audio ingress. A reservation can stop
  // earlier work but is never a transcript, model input or execution grant.
  listen(owner: string, release: () => void) {
    const turn = this.replace(owner);
    const signal = AbortSignal.any([this.signal, turn.controller.signal]);
    signal.addEventListener("abort", release, { once: true });
    return {
      signal,
      finish: () => {
        if (this.turns.get(owner) !== turn) return;
        this.turns.delete(owner);
        turn.controller.abort();
      },
    };
  }
  cancelListening() {
    for (const [owner, turn] of this.turns)
      if (!turn.question) this.interrupt(owner, turn.id);
  }
  signalFor(question: AssistantItem) {
    for (const turn of this.turns.values()) if (turn.question === question)
      return AbortSignal.any([this.signal, turn.controller.signal]);
    return AbortSignal.abort();
  }
  activeQuestion(owner: string) { return this.turns.get(owner)?.question; }
  active(owner: string) { return this.turns.get(owner)?.id; }
  interrupt(owner: string, id: unknown) {
    const turn = this.turns.get(owner);
    if (!turn || turn.id !== id) throw new Error("本轮已结束或已换成新的请求。");
    this.turns.delete(owner);
    turn.controller.abort();
  }
  finish(question: AssistantItem) {
    for (const [owner, turn] of this.turns) if (turn.question === question) this.turns.delete(owner);
  }

  private pending: Promise<unknown> = Promise.resolve();
  enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.pending.then(task, task);
    this.pending = next.catch(() => undefined);
    return next;
  }

  private items: AssistantItem[];
  get entries(): readonly AssistantItem[] {
    return this.items;
  }
  clear() {
    this.ports.store.clearAssistantItems();
    this.stop();
    this.lifetime = new AbortController();
    this.items = [];
    this.ports.host.toViewers({ type: "assistant_reset" });
  }
  private persist(item: AssistantItem): void {
    this.ports.store.putAssistantItem(item.id, item.order ?? item.ts, item);
  }

  exclude(passages: { item: AssistantItem; dialogue: NonNullable<AssistantItem["dialogue"]> }[]) {
    const changes = passages.map(({ item: before, dialogue }) => {
      const index = this.items.indexOf(before);
      if (index < 0) throw new Error("这句答复已变化，请重新核对。");
      const after: AssistantItem = { ...before, dialogue: { ...dialogue, excluded: true } };
      return { id: before.id, index, before, after };
    });
    this.ports.store.replaceAssistantItems(changes);
    for (const { index, after } of changes) this.items[index] = after;
  }

  isolate(item: AssistantItem) {
    if (item.memoryOnly || !this.items.includes(item)) return;
    item.memoryOnly = true;
    this.persist(item);
  }

  /** Adds or replaces an item and tells every phone. */
  put(item: AssistantItem, broadcast = true): AssistantItem {
    const i = this.items.findIndex((x) => x.id === item.id);
    const prior = this.items[i];
    const last = this.items.at(-1);
    const moved = prior && prior.ts !== item.ts;
    // SQLite, socket and client must agree even when several messages
    // arrive in one millisecond. Never move a card on a status-only edit.
    const order = prior && !moved ? prior.order : last ? Math.max(item.ts, (last.order ?? last.ts) + 1) : item.ts;
    if (order !== undefined && order !== item.ts) item.order = order;
    else delete item.order;
    this.persist(item);
    let prune = false;
    if (i >= 0) {
      if (moved) {
        this.items.splice(i, 1);
        this.items.push(item);
      } else this.items[i] = item;
    } else {
      this.items.push(item);
      if (this.items.length > MAX_ITEMS) {
        this.items.splice(0, this.items.length - MAX_ITEMS);
        prune = true;
      }
    }
    if (prune) this.ports.store.pruneAssistantItems(MAX_ITEMS);
    if (broadcast) this.ports.host.toViewers({ type: "assistant_item", item });
    return item;
  }
}

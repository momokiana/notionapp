import type { ConvEvent, RpcResult } from "@xiaoaixiaoai/protocol";

export const JUMP_CAP = 5000;
const KEEP_EVENTS = 4000;

function posOf(e: ConvEvent): bigint | null {
  return e.pos && /^\d+$/.test(e.pos) ? BigInt(e.pos) : null;
}

/** A delayed partial snapshot must not undo a completed streamed row. */
function mergeEvents(old: ConvEvent[], add: ConvEvent[]): ConvEvent[] {
  const byId = new Map(old.map((e) => [e.id, e]));
  for (const e of add) {
    const current = byId.get(e.id);
    if (!current || current.partial || !e.partial) byId.set(e.id, e);
  }
  return [...byId.values()]
    .sort((a, b) => {
      const ap = posOf(a);
      const bp = posOf(b);
      if (ap !== null && bp !== null) return ap < bp ? -1 : ap > bp ? 1 : 0;
      return (a.pos ?? String(a.ts)).localeCompare(b.pos ?? String(b.ts));
    })
    .slice(-KEEP_EVENTS);
}

type Page = RpcResult<"session.events">;

export function checkedPage(session: string | undefined, page: Page) {
  if ((session && page.sessionKey !== session) || page.events.some(e => e.session !== page.sessionKey))
    throw new Error("原会话已经切换，请重新打开。");
  return page;
}

export function nextCursor(before: string, page: Page) {
  if (!page.more) return null;
  const cursor = page.nextBefore ?? page.events[0]?.pos;
  if (!cursor || cursor === before || !page.events.length) throw new Error("暂时无法继续向前读取。");
  return cursor;
}

type History = {
  live: ConvEvent[];
  earlier: ConvEvent[];
  before?: string | null;
  revision: number;
};

export const initialHistory: History = { live: [], earlier: [], revision: 0 };

type Change =
  | { kind: "stream"; event: ConvEvent }
  | { kind: "snapshot"; events: ConvEvent[] }
  | { kind: "earlier"; events: ConvEvent[]; revision: number; before: string | null };

/** Keep buffered events and the pagination cursor consistent. A recovery
 * page after a gap invalidates any earlier page still in flight. */
export function reduceHistory(state: History, change: Change): History {
  if (change.kind === "earlier") {
    if (change.revision !== state.revision) return state;
    const earlier = new Map([...change.events, ...state.earlier].map(e => [e.id, e]));
    return { ...state, earlier: [...earlier.values()], before: change.before };
  }
  if (change.kind === "stream") return { ...state, live: mergeEvents(state.live, [change.event]) };
  const first = change.events[0];
  if (!first) return state;
  const last = state.live.at(-1);
  const oldestNew = posOf(first);
  const newestOld = last && posOf(last);
  if (newestOld != null && oldestNew !== null && oldestNew > newestOld && !state.live.some(e => e.id === first.id)) {
    return { ...initialHistory, live: change.events, revision: state.revision + 1 };
  }
  return { ...state, live: mergeEvents(state.live, change.events) };
}

export function visibleHistory({ live, earlier }: History): ConvEvent[] {
  const seen = new Set(live.map(e => e.id));
  return [...earlier.filter(e => !seen.has(e.id)), ...live];
}

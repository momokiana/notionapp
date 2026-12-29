export const automaticPages = 3;

/** An invitation to read a specific event takes priority over a live question.
 * The question is a scroll destination only. It has no transcript id. */
export function conversationTarget(input: {
  event?: string;
  initialReading?: string;
  preferLatest?: boolean;
  rows: readonly { id: string }[];
  ready: boolean;
  hasQuestion: boolean;
  before?: string | null;
  seekPages: number;
  loadingEarlier: boolean;
  canSeek: boolean;
}) {
  const { event, initialReading, rows, ready, hasQuestion, before, seekPages, loadingEarlier, canSeek } = input;
  const first = event || (hasQuestion || input.preferLatest ? undefined : initialReading);
  const found = ready && !!first && rows.some((row) => row.id === first);
  const missing = ready && !!first && !found;
  const seeking = missing && !!before && canSeek && seekPages < automaticPages;
  // The budget is charged as a request starts. The final page can still be in flight.
  const waiting = missing && (seeking || loadingEarlier);
  const question = ready && hasQuestion && !found && !waiting;
  const focus = !ready || waiting || question ? undefined : found ? first : rows.at(-1)?.id;
  const hint = event && missing
    ? waiting
      ? "正在向前查找这条原话…"
      : before
        ? "已加载的记录中没找到这条原话，可以向前翻或查看上下文。"
        : "没有找到对应原话，请查看上下文。"
    : undefined;
  return { first, seeking, focus, question, hint };
}

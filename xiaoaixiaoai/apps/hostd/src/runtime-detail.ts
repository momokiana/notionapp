import { OFFLINE } from "./runtime-errors.ts";
import {
  isRuntimeId,
  RUNTIME_DETAIL_LIMIT,
  type RuntimePendingQuestion,
  type RuntimeQuestionItem,
  type RuntimeSessionDetail,
  type RuntimeSessionMessage,
  type SessionRuntime,
} from "@xiaoaixiaoai/protocol";
import { row, label } from "./runtime-input.ts";
import { sessionActivity, states, sessionTelemetry, subagentCounts, type SessionPolicy } from "./runtime-catalog.ts";

function clipMessageText(value: unknown, max = 64_000): string {
  if (typeof value !== "string") return "";
  const chars = Array.from(value.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\p{Cf}]/gu, " "));
  return (chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join("")).trim();
}

export function sanitizeDetail(
  runtime: SessionRuntime,
  raw: Record<string, unknown>,
  policy: SessionPolicy = {},
): RuntimeSessionDetail {
  const project = row(raw.project);
  const session = row(raw.session);
  if (
    !project ||
    !isRuntimeId(project.id) ||
    !session ||
    !isRuntimeId(session.id) ||
    typeof session.state !== "string" ||
    !states.has(session.state)
  ) {
    throw OFFLINE();
  }
  const safeProjectTitle =
    typeof project.title === "string" && !/[/\\\uD800-\uDFFF]/u.test(project.title)
      ? label(project.title, "未命名项目")
      : "未命名项目";
  const activity = sessionActivity(runtime, session, policy);
  const rawMessages = Array.isArray(raw.messages) ? raw.messages.slice(-RUNTIME_DETAIL_LIMIT) : [];
  const messages: RuntimeSessionMessage[] = [];
  for (const item of rawMessages) {
    const m = row(item);
    if (
      !m ||
      typeof m.id !== "string" ||
      (m.role !== "user" && m.role !== "assistant" && m.role !== "tool" && m.role !== "system")
    )
      continue;
    const text =
      isRuntimeId(m.turnId) && typeof m.text === "string" && m.text.length <= 64_000
        ? m.text
        : clipMessageText(m.text, 64_000);
    if (!text) continue;
    const phase = runtime === "codex" && m.role === "assistant" &&
      (m.phase === "commentary" || m.phase === "final_answer") ? m.phase : undefined;
    messages.push({
      id: m.id.slice(0, 128),
      ...(phase ? { phase } : {}),
      ...(isRuntimeId(m.turnId) ? { turnId: m.turnId } : {}),
      ...(m.partial === true || phase === "commentary" ? { partial: true } : {}),
      ...(m.truncated === true || text !== m.text ? { truncated: true } : {}),
      role: m.role,
      text,
      ...(typeof m.ts === "number" && Number.isSafeInteger(m.ts) && m.ts > 0 ? { ts: m.ts } : {}),
      ...(typeof m.toolName === "string" && m.toolName ? { toolName: label(m.toolName, "tool") } : {}),
      ...(typeof m.isError === "boolean" ? { isError: m.isError } : {}),
    });
  }
  const rawQuestions = Array.isArray(raw.pendingQuestions) ? raw.pendingQuestions.slice(0, 16) : [];
  const pendingQuestions: RuntimePendingQuestion[] = [];
  for (const item of rawQuestions) {
    const qWrap = row(item);
    if (
      !qWrap ||
      typeof qWrap.callId !== "string" ||
      !qWrap.callId ||
      (qWrap.state !== "open" && qWrap.state !== "continued" && qWrap.state !== "readonly") ||
      !Array.isArray(qWrap.questions)
    )
      continue;
    const questions: RuntimeQuestionItem[] = [];
    for (const rq of qWrap.questions.slice(0, 16)) {
      const q = row(rq);
      if (!q || typeof q.id !== "string" || !q.id) continue;
      const question = clipMessageText(q.question, 2000);
      if (!question) continue;
      const options = Array.isArray(q.options)
        ? q.options
            .map(row)
            .filter((o): o is Record<string, unknown> => o !== undefined)
            .slice(0, 32)
            .map((o) => ({
              label: clipMessageText(o.label, 400),
              ...(typeof o.description === "string" && o.description
                ? { description: clipMessageText(o.description, 1000) }
                : {}),
            }))
            .filter((o) => Boolean(o.label))
        : undefined;
      questions.push({
        id: q.id.slice(0, 128),
        ...(typeof q.header === "string" && q.header ? { header: clipMessageText(q.header, 200) } : {}),
        question,
        ...(typeof q.detail === "string" && q.detail ? { detail: clipMessageText(q.detail, 4000) } : {}),
        ...(options?.length ? { options } : {}),
        ...(q.multiSelect === true ? { multiSelect: true } : {}),
      });
    }
    if (questions.length) {
      pendingQuestions.push({
        callId: qWrap.callId.slice(0, 128),
        state: runtime === "antigravity" && !activity.canSend ? "readonly" : qWrap.state,
        questions,
      });
    }
  }
  const updatedAt =
    typeof session.updatedAt === "number" && Number.isSafeInteger(session.updatedAt) && session.updatedAt > 0
      ? session.updatedAt
      : undefined;
  return {
    runtime,
    project: { id: project.id, title: safeProjectTitle },
    session: {
      id: session.id,
      title: label(session.title, "未命名会话"),
      ...activity,
      ...sessionTelemetry(session),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      ...subagentCounts(session),
    },
    messages,
    pendingQuestions,
    ...(typeof raw.readOnlyReason === "string" && raw.readOnlyReason
      ? { readOnlyReason: clipMessageText(raw.readOnlyReason, 400) }
      : {}),
  };
}

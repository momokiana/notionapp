import type { ConvEvent } from "@xiaoaixiaoai/protocol";
import { clip, oneLine } from "./speech.ts";
export const READ_PAGE_DEFAULT_CHARS = 20_000;
const READ_PAGE_MIN_CHARS = 1_000;
const READ_PAGE_MAX_CHARS = 28_000;
const EVENT_USER_MAX_CHARS = 8_000;
const EVENT_ASSISTANT_MAX_CHARS = 64_000;

export function isCommandToolName(name: string | undefined): boolean {
  const t = (name ?? "").toLowerCase();
  return (
    t === "run_command" ||
    t === "exec_command" ||
    t === "exec" ||
    t === "bash" ||
    t === "shell" ||
    t === "sh" ||
    t === "terminal" ||
    t === "powershell" ||
    t === "run_shell_command" ||
    t === "ptc" ||
    t === "code_execution" ||
    t === "python"
  );
}

type Pagination = { offset?: unknown; maxChars?: unknown; defaultPageSize?: number };

/** Track whole rows in the same Unicode code points used for pagination.
 * Neither user-supplied labels nor matching text elsewhere can put a
 * clipped or off-page event into the set of visible evidence. */
export function transcriptPage(events: ConvEvent[], identifyTurns: boolean, opts: Pagination) {
  const out: string[] = [];
  const rows = new Map<number, ConvEvent>();
  let turn: string | undefined;
  for (const e of events) {
    // Desktop observations expose only the public dialogue. In particular,
    // a tool's name, arguments and output are never public progress.
    if (identifyTurns && e.kind !== "user_message" && e.kind !== "assistant_message" && e.kind !== "turn_end") continue;
    if (identifyTurns && (e.kind === "user_message" || e.kind === "assistant_message") && turn !== e.turnId) {
      turn = e.turnId;
      out.push("[轮次 " + (turn ?? "未知") + "]");
    }
    switch (e.kind) {
      case "user_message":
        if (!e.synthetic) out.push(`[我对它说] ${clip(e.text, EVENT_USER_MAX_CHARS)}`);
        break;
      case "assistant_message": {
        if (e.phase === "commentary" && !identifyTurns) break;
        const text = clip(e.text, EVENT_ASSISTANT_MAX_CHARS);
        if (!e.truncated && Array.from(text).length <= EVENT_ASSISTANT_MAX_CHARS) rows.set(out.length, e);
        out.push((e.phase === "commentary" ? "[公开进度 " + e.ts + "] " :
          e.phase === "final_answer" ? "[本轮答复 " + e.ts + "] " : "[它] ") + text);
        break;
      }
      case "tool_call": {
        const arg = clip(oneLine(toolInput(e.input)), 160);
        out.push(arg ? `[它调用工具] ${e.name}：${arg}` : `[它调用工具] ${e.name}`);
        break;
      }
      case "tool_result": {
        const rawOut = typeof e.output === "string" ? e.output.trim() : "";
        if (e.is_error) {
          out.push(`[它的工具出错${e.name ? `:${e.name}` : ""}] ${clip(rawOut, 3500)}`);
        } else if (rawOut) {
          const isCommandTool =
            isCommandToolName(e.name) || /\n状态：|\n输出：|\bCommand exited with code\b|\bexit=\d+/i.test(rawOut);
          const isPlaceholder = rawOut === `${e.name ?? "tool"}（调用）` || !rawOut.includes("\n");
          if (isCommandTool && !isPlaceholder) {
            out.push(`[工具输出:${e.name || "command"}]\n${clip(rawOut, 4000)}`);
          } else if (isCommandTool && /\bexit=|\bCommand exited|状态：|日志：/i.test(rawOut)) {
            out.push(`[工具输出:${e.name || "command"}] ${clip(rawOut, 4000)}`);
          } else if (rawOut !== `${e.name ?? "tool"}（调用）`) {
            out.push(`[工具结果:${e.name || "tool"}] ${clip(oneLine(rawOut), 240)}`);
          }
        }
        break;
      }
      case "turn_end":
        out.push("[这一轮结束]");
        break;
    }
  }
  const text = out.join("\n") || "（没有对话记录）";
  const page = paginateText(text, opts);
  const visible = new Set<ConvEvent>();
  let start = 0;
  for (const [index, line] of out.entries()) {
    const end = start + Array.from(line).length;
    const row = rows.get(index);
    if (row && start >= page.start && end <= page.end) visible.add(row);
    start = end + 1;
  }
  return { text, body: page.body, note: page.note, visible };
}

function paginateText(text: string, opts: Pagination) {
  const chars = Array.from(text);
  const total = chars.length;
  const rawPage = Number(opts.maxChars);
  const pageSize =
    Number.isFinite(rawPage) && rawPage > 0
      ? Math.min(Math.max(Math.trunc(rawPage), READ_PAGE_MIN_CHARS), READ_PAGE_MAX_CHARS)
      : (opts.defaultPageSize ?? READ_PAGE_DEFAULT_CHARS);
  const hasOffset =
    opts.offset !== undefined && opts.offset !== null && opts.offset !== "" && Number.isFinite(Number(opts.offset));

  if (!hasOffset) {
    if (total <= pageSize) return { body: text, start: 0, end: total };
    const start = Math.max(0, total - pageSize);
    const prevOffset = Math.max(0, start - pageSize);
    return {
      body: chars.slice(start, total).join(""), start, end: total,
      note: `（共 ${total} 字，当前显示末尾第 ${start}～${total} 字；前面还有 ${start} 字，传 offset=${prevOffset} 可往前翻，或传 offset=0 从头读）`,
    };
  }

  const start = Math.min(Math.max(0, Math.trunc(Number(opts.offset))), total);
  const end = Math.min(total, start + pageSize);
  const parts = [`共 ${total} 字，当前第 ${start}～${end} 字`];
  if (end < total) parts.push(`后面还有 ${total - end} 字，传 offset=${end} 继续读`);
  else parts.push("已到末尾");
  if (start > 0) parts.push(`前面可传 offset=${Math.max(0, start - pageSize)}`);
  return {
    body: chars.slice(start, end).join(""), start, end,
    note: `（${parts.join("；")}）`,
  };
}

export function toolInput(input: unknown): string {
  if (input && typeof input === "object") {
    const o = input as Record<string, unknown>;
    for (const k of ["summary", "command", "description", "file_path", "path", "pattern", "url", "query", "prompt"]) {
      if (typeof o[k] === "string" && (o[k] as string).trim()) return o[k] as string;
    }
    if (Object.keys(o).length === 0) return "";
    return JSON.stringify(input);
  }
  return String(input ?? "");
}

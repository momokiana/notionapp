import { appointmentChoice, scheduleResume, sourceChoice, timeBasis } from "./owner-tools.ts";
import type { ToolDef } from "./llm.ts";

const str = { type: "string", minLength: 1 };
const num = { type: "number" };
const reviewSchema = {
  type: "object", properties: { assessment: str, next: str }, additionalProperties: false, required: ["assessment"],
};
function tool(name: string, description: string, properties = {}, required: string[] = []): ToolDef {
  return { name, description, input_schema: { type: "object", properties, required, additionalProperties: false } };
}

// Desktop control, confirmation, permission changes and deletion are manual
// interfaces. There is no model tool for arbitrary device/session RPC.
export const READ_TOOLS = [
  tool("list_agents", "只列本次获准的 Agent、分工和状态，key 供查证用。"),
  tool("read_agent", "按完整 key 回查原会话最新运行观测和原话。长文按 offset 继续查。", {
    agent: str, limit: num, offset: num, max_chars: num,
    images: { description: "看原图时传 latest 取最新一组，或传本轮同会话的图片编号数组。省略只查文字和可见图片索引。",
      anyOf: [{ type: "string", enum: ["latest"] }, { type: "array", items: str, minItems: 1, maxItems: 6 }] },
  }, ["agent"]),
];
export const SUPERVISION_TOOLS = [
  tool("start_supervision", "为具体 Agent 准备托管交接卡。同一会话改口先核对原托管，用新目标重新交接，确认后才替换。未指定新期限时保留原截止时间。", {
    agent: str, goal: str, acceptance: str, confirm_before: str, report_when: { type: "string", description: "本人对作息、交班时间或免打扰的要求。未提及就省略。" }, hours: num, check_minutes: num, max_turns: num,
  }, ["agent", "goal", "acceptance"]),
  tool("list_supervisions", "核对已确认的托管，包括已结束的交接。指定 id 看约定、实际读取、方向判断、漏查、跟进和结束原因。按 nextOffset 续查。", {
    id: str, offset: { type: "integer", minimum: 0 },
  }),
  tool("stop_supervision", "停止指定编号的托管。后台结束前先核对原会话，提供 review。", { id: str, review: reviewSchema }, ["id"]),
];
export const FOLLOW_UP = tool("follow_up_agent", "仅为当前托管会话拟跟进草稿，等本人确认。", {
  agent: str, text: str, review: reviewSchema,
}, ["agent", "text"]);
export const PERSONAL_TOOLS = [
  tool("list_reminders", "查生活提醒。问某一天填本地 date，跨日期逐日查询并分别选择汇总，零条也有凭据。问生效总数时选汇总的 id，问全部生效时刻选 list，完整清单选 all（含暂停、已到时和范围内的 Agent 状态提醒，后三者不计入生效总数）。问某条只选相应资料，用 {id, topic:本人本轮所问对象原话}。", {
    date: { ...str, description: "只查当地指定日期的生活提醒，YYYY-MM-DD。不填查所有日期。" },
    time: { ...str, description: "问具体时刻会不会响，配合 date 填本地 HH:mm，按那一分钟统计生效的生活提醒，零条也可选择。" },
    query: { ...str, maxLength: 120, description: "想知道某件事实际有几条提醒、改口前的是否还会响，用本人当轮原话中的具体对象查标题。可与 date 同用。返回的零条也仅指这次范围。未排期条件另查 search_work。" },
    offset: { type: "integer", minimum: 0, description: "按返回的 offset 续查单条资料，汇总不受分页影响。" },
  }),
  tool("set_reminder", "设置一个短时倒计时（in_minutes）或已授权 Agent 的状态提醒（agent 和 until），正文用本人原文。日程和多项安排用 plan_commitments。", {
    text: str, in_minutes: num, basis: timeBasis, resume: scheduleResume, agent: str, until: { type: "string", enum: ["blocked","finished"] },
    source: sourceChoice, continuation: { ...str, description: "沿用待补充事项时提供编号" },
    ...appointmentChoice,
  }, ["text"]),
];
export const REPLY_MODE = tool("set_reply_mode", "切换回复方式，voice 为文字加语音。", {
  mode: { type: "string", enum: ["text","voice"] },
}, ["mode"]);

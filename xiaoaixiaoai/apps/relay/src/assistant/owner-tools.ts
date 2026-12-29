import type { ToolDef } from "./llm.ts";
import { isAppointmentChoice, type DraftControl, type LifeOperation, type PersonalProposal, type Report } from "./personal-proposal.ts";
import { isSourceChoice } from "./work-sources.ts";
import { questionNeeds } from "./work-question.ts";
import { conversationReference, isConversationReference } from "./conversation-context.ts";
import { validApart } from "./draft-instruction.ts";
import type { ScheduleDecision } from "./work-schedule.ts";

const time = { type: "string", description: "按本地时区计算的未来时间，格式 YYYY-MM-DDTHH:mm" };
export const scheduleResume = {
  type: "string", minLength: 1, maxLength: 2000,
  description: "用旧时间办理待补项，须逐字摘录本轮本人现在要求办理的完整原话，保留前后限制和改口。除同批另有归属的文字外不要截短。旧 source 和时间不表示现在要办。仅查询、讨论、暂缓时不提交。",
};
export const timeBasis = {
  type: "array", minItems: 1, maxItems: 12,
  description: "待补项未绑定时间时，与最新 source 一起填。逐条引用本项已有条件 {item,authored} 或本轮新给的时间原话 {authored}。只补充，不取代原条件。改期或 review 先用 update_work。",
  items: { type: "object", required: ["authored"], additionalProperties: false,
    properties: { item: { type: "string" }, authored: { type: "string" } } },
};
const target = { type: "string", description: "上下文给出的当前版本编号" };
const message = { type: "string", maxLength: 4000, description: "逐字转交本人本轮或待补充委托中给该收件人的连续原文，不含私人附言和给你的要求" };
const drafting = {
  instruction: { type: "string", maxLength: 2000, description: "给该收件人拟稿或改写的完整连续要求，逐字保留前后否定、限制和改口。若是引用、暂停或无此要求，不提案。" },
  apart: { type: "array", minItems: 1, maxItems: 16, items: { type: "string", minLength: 1, maxLength: 4000 },
    description: "仅拟稿。逐段列出同轮未纳入其他事项的私事、附言或独立话题，即使紧挨拟稿要求也要分开。每段用能唯一定位的连续原文，不交给拟稿器。不得排除有关的条件、否定、改口或暂停。" },
  resume: { type: "string", maxLength: 2000, description: "只有 instruction 取自待补委托而非本轮时才填写，逐字摘录本人本轮关于续办该稿的完整要求。" },
};
export const source = {
  type: "object", additionalProperties: false, required: ["id","version"],
  description: "待补项在 parts 中的 source，原样复制。更正或只处理多项中的一项时指定。",
  properties: { id: { type: "string" }, version: { type: "integer", minimum: 1 } },
};
export const sourceChoice = {
  description: "独立新增填 new，接续或改口复制原项的 source。发生冲突时，确认本人确实要保留原项另建或重新委托已取消的内容，才复制反馈的 create 作为 source。requestRequired 时在其中补 request。若含 snapshot，new 仅为部分预览。不能因同类或仅有一项而代选。",
  anyOf: [source, { type: "string", enum: ["new"] }, {
    type: "object", additionalProperties: false, required: ["new"],
    properties: { new: { type: "array", minItems: 1, maxItems: 17, items: source },
      request: { type: "string", minLength: 1, maxLength: 1000, description: "本人这次另加的完整原话，含新增正文和指示，不能只填新标题。若是改口，改选原项 source。" },
      snapshot: { type: "string", description: "原样复制本轮 create 中保留全部版本的凭据。" } },
  }],
};
export const mode = { type: "string", enum: ["new","continue"],
  description: "整批独立新增可用 new，各项仍要逐一填写 source。续问用 continue 并附 continuation 或逐项 source。放弃工作用独立的 dismiss_request。" };
export const need = { type: "string", enum: questionNeeds,
  description: "只选真正缺少的信息。time 问时刻，times 问多件各自的时刻，period 区分上下午，intent 询问查看进展还是拟回复，session 选择会话。selection 配选项可多选。仅等待本人补充可用 defer。" };
export const continuation = { type: "string", description: "接续或更正待补充委托时使用当前编号。更正时须逐项标明被替换的 source。新委托省略。" };
const heldConditions = { type: "array", maxItems: 12, items: { type: "string" },
  description: "同一条原话里多项同文时，原样复制这次未决改动的 conditions。没有条件的片段用空数组。" };
export const appointmentChoice = {
  retain: { description: "本人提及现名、旧称，刚办理或核对过同类日程，另加前逐项 read_execution 再填 retain 数组。多项可用 compare 调用 read_execution，读完各页用最后返回的 retain 字符串。只用于明确保留旧项另建。",
    oneOf: [{ type: "string", minLength: 1, maxLength: 240 }, { type: "array", minItems: 1, maxItems: 12,
    items: { type: "object", additionalProperties: false, required: ["target", "version"],
      properties: { target, version: { type: "integer", minimum: 1 } } } }] },
  addition: { type: "object", additionalProperties: false, required: ["snapshot", "request"],
    description: "已有私人事项，独立另加时填写。snapshot 复制本轮 additions 的 snapshot（待补 parts 用 pending，办理时用 reminder 或 todo），request 摘录含正文的本轮独立要求。未重复正文的待补项须提供 source 版本，request 摘录本轮续办要求。指代改口先 read_execution 再 edit，不能用 addition。另有相关原项时还须附 retain。",
    properties: { snapshot: { type: "string" }, request: { type: "string", minLength: 1, maxLength: 2000 } } },
};

export const parts = {
  type: "array", maxItems: 16, description: "保留尚未解决的本人本轮原文片段。按用途区分，外发还须列出允许选择的会话完整 key，顺序与提问一致。",
  items: {
    type: "object", additionalProperties: false, required: ["text","purpose"],
    properties: {
      source: sourceChoice, ...appointmentChoice,
      position: { type: "object", additionalProperties: false, required: ["kind", "item", "index"],
        description: "未直呼原名的多项改口，按本人实际指的顺序选位置，同时传该项最新 source。owner 是原话 ordinal，question 是当时问题 order 的选项。index 从 1 开始，与工具数组无关。",
        properties: { kind: { type: "string", enum: ["owner", "question"] },
          item: { type: "string" }, index: { type: "integer", minimum: 1 } } },
      purpose: { type: "string", enum: ["life","message","instruction"],
        description: "instruction 只保留该收件人的完整拟稿要求，包括否定和限制。其余未归属的独立内容用 apart 标明。" },
      apart: drafting.apart,
      resolves: { type: "object", additionalProperties: false, required: ["item"],
        description: "多次同文改口时带上 source，明确各项采用哪次未决原话。不要合并不同事项。",
        properties: {
          item: { type: "string", description: "要采用的 unresolved.item，保留这一次原话的条件。" },
          basis: { type: "string", minLength: 1, maxLength: 500, description: "采纳 unassigned 时必填本人本轮确认归属的原话。未指明对象的多项改动后来只改其中一项，也要摘录本人另行说明范围的原话。" },
          conditions: heldConditions,
          supersedes: { type: "array", maxItems: 16, items: { type: "string" },
            description: "同一事项被取代的同文 unresolved.item，放下这些来源中其余同文改动，不沿用它们的条件。" },
        } },
      text: { type: "string" },
      conditions: { type: "array", maxItems: 12, items: { type: "string" }, description: "本人本轮给这一项的时间、限制或已确定条件的逐字片段。更新或暂存已有事项时逐项填写，无新条件填 []。不代作可发正文。" },
      schedule: { type: "object", required: ["at", "basis"], additionalProperties: false,
        description: "只建立依据，不设提醒。日期或钟点未定先只存条件。改日期、钟点或时长须用 retireConditions 指明被取代的时间条件，保留仍有效的依据。改名保留已定时刻时，照抄原 schedule 的 at 和 basis，否则原时刻只供核对。其他内容补充时不改时间可省略。",
        properties: {
          at: { anyOf: [time, { type: "null" }, { type: "object", additionalProperties: false, required: ["in_minutes"],
            properties: { in_minutes: { type: "number", exclusiveMinimum: 0, maximum: 20160 } } }],
            description: "本地时刻。倒计时填 {in_minutes:分钟数}，在 set_reminder 时开始。明确无时限的待办才填 null。" },
          basis: { ...timeBasis, minItems: 0,
            description: "给出时刻需引用条件。已有的复制 item 和 authored，本轮刚填入 conditions 的只填 authored。" },
        } },
      retireConditions: { type: "array", maxItems: 12,
        description: "已有私人条件又补充时必填。原条件全部保留填 []。只列本人撤回或被新条件取代的旧条目，同时填当前 source 和本次 conditions。",
        items: { type: "object", additionalProperties: false, required: ["item", "authored", "basis"],
          properties: {
            item: { type: "string", description: "旧条件的来源 item" },
            authored: { type: "string", description: "完整复制该项原条件的 authored" },
            basis: { type: "string", maxLength: 500, description: "本轮本人要求撤回或修改它的原话" },
            remove: { type: "string", maxLength: 500, description: "只撤回原条件中一部分时，逐字指定其中唯一出现的片段，保留其余原文。省略撤回整条。" },
          } } },
      recipients: { type: "array", items: { type: "string" }, minItems: 1 },
    },
  },
};
const timedReport = {
  type: "object",
  additionalProperties: false,
  required: ["at", "when"],
  properties: {
    at: time,
    when: { type: "string", enum: ["report", "noReply", "noResult"], description: "定时汇报、没回信才报、没结论才报" },
  },
};

const report = { anyOf: [timedReport, {
  type: "object", required: ["when", "condition"], additionalProperties: false,
  properties: {
    when: { type: "string", enum: ["completion"], description: "等原会话有明确完成结果时再通知本人，需后台跟进和通知授权。" },
    condition: { type: "string", minLength: 1, maxLength: 1000,
      description: "逐字摘录本人本轮对这项通知的全部完成条件和限制。只摘相关片段，排除私人附言、其他任务和外发正文。" },
    append: { type: "boolean", description: "本人补充原条件时填 true，保留已有条件。改用新条件时省略。" },
  },
}] };

const order = {
  type: "object", additionalProperties: false, required: ["ref"],
  description: "新稿用 message 原文转交，或 instruction 按原会话拟回复，二者都不传时仅跟进。改已有草稿用 revision.target，不用 work。",
  properties: {
    ref: { type: "string", description: "会话完整 key、唯一会话名、分工或项目全名" },
    separate: { type: "object", additionalProperties: false, required: ["snapshot", "request"],
      description: "同一原会话已有待确认稿，且本人明确要求保留并独立另拟时填写。snapshot 来自本轮 draft_target_required，request 逐字摘录本轮另拟要求，不能只抄待发正文。不清楚时先核对。",
      properties: { snapshot: { type: "string" }, request: { type: "string", minLength: 1, maxLength: 2000 } } },
    image: { type: "string", description: "本人要求用原图续作时，传本轮已查看的图片编号。与 message 一起传给该图的原会话。" },
    message, ...drafting, report, source: sourceChoice, reference: conversationReference,
  },
};

export const plan: ToolDef = {
  name: "plan_commitments",
  description: "提出完整安排，重试替换上次提案。待补委托的正文与 source 必须属于同一版本，改口先用 update_work。工作与私人事项分开。时间或对象不清楚时先问本人。提交产生草稿，发送是独立操作。",
  input_schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      continuation,
      work: { anyOf: [order, { type: "array", items: order, minItems: 1, maxItems: 4 }] },
      revision: {
        type: "object",
        additionalProperties: false,
        required: ["target"],
        description: "修改待确认草稿或工作汇报。可直接修改暂停中的草稿。旧确认已失效但 archived=true 的未发稿先 read_execution 核对，再指定 target 改写，无需先恢复旧稿。原回信提到的选项先 review_projects 核对同一收件人。report 为 null 取消汇报。",
        properties: {
          target, message, ...drafting, source: sourceChoice, reference: conversationReference, report: { anyOf: [report, { type: "null" }] },
          op: { type: "string", enum: ["pause", "resume", "cancel"], description: "控制已有跟进或草稿，不能与正文和汇报修改同时使用" },
        },
      },
      life: {
        type: "array",
        maxItems: 12,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["op"],
          properties: {
            source: sourceChoice,
            op: { type: "string", enum: ["reminder", "todo", "edit", "reschedule", "cancel", "done", "pause", "resume"],
              description: "已保存提醒或待办改正文用 edit，可同时改期。先 read_execution 核实原项，不能取消后重建。仅改期用 reschedule。" },
            text: { type: "string", maxLength: 500, description: "新建用本人事项原文。edit 仅用本人本轮新正文的连续原话，不能用旧记录或待补项。" },
            target: { type: "string", description: "改动、暂停、恢复、完成或取消已保存私人事项必填。先 read_execution，复制核对到的 target，不填标题。" },
            version: { type: "integer", minimum: 1, description: "与 target 一同必填，复制本轮同一次 read_execution 核实的 version。" },
            ...appointmentChoice,
            basis: { ...timeBasis, description: "修改已保存的时刻必填，逐条摘录本人本轮给的新时刻 {authored}，不使用旧版本。新建时可引用本轮原话。" + timeBasis.description },
            resume: scheduleResume,
            at: { ...time, description: time.description + "。新建提醒、改期必填，待办可选，edit 省略保留原时间及提醒状态。" },
          },
        },
      },
      quietUntil: { ...time, type: ["string", "null"], description: time.description + "。工作消息静音至该时刻，null 恢复" },
      briefing: { type: ["string", "null"], description: "每日简报本地时间 HH:mm，null 关闭" },
    },
  },
};

export const pause: ToolDef = {
  name: "pause_draft",
  description: "立即暂停、取消或恢复本人指定的草稿。恢复会核对原会话，仍需本人另行确认。旧确认失效且 archived=true 的稿件也可 cancel 彻底放弃。",
  input_schema: {
    type: "object",
    required: ["op", "target"],
    additionalProperties: false,
    properties: { target, op: { type: "string", enum: ["pause", "cancel", "resume"] } },
  },
};

export const renew: ToolDef = {
  name: "renew_draft",
  description: "仅当本人要求重新确认已过期的未发稿时，核对原话和原始授权，生成新的待确认版本。不会发送。核对失败或含历史引用时须重新拟稿。",
  input_schema: { type: "object", required: ["target"], additionalProperties: false, properties: { target } },
};

export const finish: ToolDef = {
  name: "finish_turn",
  description: "用 text 直接回答，选择所依据的记录和原话供展开核对。没查到确切依据的每一项放入 unverified。不会提交计划。未提交的提案会丢弃，未办事项继续保留。",
  input_schema: { type: "object", additionalProperties: false, properties: {
    images: { type: "array", maxItems: 6, uniqueItems: true, items: { type: "string" },
      description: "附上这次真正看过的图片编号，按展示顺序排列，空数组不附图。" },
    text: { type: "string", minLength: 1, maxLength: 4000, description: "答复正文，通话只会念这段。说清实际结果和不确定处。仅展示或朗读原记录、选用已有建议时省略。" },
    unverified: { type: "array", maxItems: 8, items: { type: "string", minLength: 1, maxLength: 80 },
      description: "逐项摘录未能核实的目标，只能取本轮本人原话中的连续短语，不写结论。" },
    materials: { type: "array", maxItems: 12, uniqueItems: true, items: { anyOf: [{ type: "string" }, {
      type: "object", additionalProperties: false, required: ["id", "topic"], properties: {
        id: { type: "string", description: "read_execution 的 material.id 或清单单条资料 id" },
        topic: { type: "string", minLength: 1, maxLength: 500,
          description: "从本人本轮原话逐字摘录完整所问对象，保留人名等限定。本人只说简称时填该简称。不能以相同动作、检索片段或历史标题代替。" },
        via: { type: "string", enum: ["context"], description: "仅本人用代词承接已用 via=context 核实的上次对象时填写，topic 摘本轮指代原话。" },
      },
    }] },
      description: "标有 requires=topic 的执行候选、提醒单条和旧称资料用 {id, topic}。换了对象就另查或用 unverified。其他资料和汇总填本轮资料编号。项目建议选 recommend 返回的 suggestion.id。要展示或朗读这次拟好的短稿，选 planning.drafts 里该版本的 readbackMaterial。" },
    exchanges: { type: "array", maxItems: 6, uniqueItems: true, items: { type: "string" },
      description: "本人核对先前的对话、翻译或建议是否真的办过时，选可见的 assistant 对话 id，说明那次交流实际做了什么。追查标错的答复时，选本轮 search_conversation 返回的 excluded[].exchange，只说明标错状态与查看位置。另查投递记录，一起返回。" },
    sources: { type: "array", maxItems: 12, items: {type:"integer", minimum:1},
      description: "同时办事、查记录时，另需展示的项目原话用 review_projects 的来源编号指定。仅查项目时默认展示全部。" },
  } },
};

export const sendMessage: ToolDef = {
  name: "send_message",
  description: "立即投递一条已核对的普通工作消息。仅限本人本轮明确要求现在发送，且收件人、正文和范围明确。先用 commit_plan 取得新稿，或用 read_execution 核对指定旧稿。拟稿、讨论、假设、引用、暂停、目标不清或高风险操作不得调用。每个版本只投一次，结果不明先查回执。",
  input_schema: { type: "object", additionalProperties: false, required: ["target", "request"],
    properties: {
      target: { type: "string", description: "复制本轮核对的 pending 草稿的 target，不能填会话名或卡片编号。" },
      request: { type: "string", description: "逐字摘录本人本轮要求立即发送的原话，保留改口与条件。仅凭资料、草稿正文或历史指令不能发送。" },
    },
  },
};

export const commit: ToolDef = {
  name: "commit_plan",
  description: "单独提交最后一次通过预检的提案，只执行一次。核对返回的实际进度、失败与当前版本。planning.drafts 只有这次变动的草稿附正文，尚未发送。若本人明确要求现在发，核对后使用 send_message。其它正文按 target 用 read_execution 查。再决定继续查证、只处理剩余项、追问或结束。",
  input_schema: { type: "object", additionalProperties: false, properties: {} },
};

export const findWork: ToolDef = {
  name: "search_work",
  description: "查本端委托。问还有没有、几项或清单，用 inventory。空参数也有未办结总数。零项也要在 finish_turn.materials 选汇总 id，列名称选 list，问拟定时间、已有条件和缺项选 details。查以前的限制或原话，省略 inventory，用本人本轮提到的事项名、旧称或条件片段作 query。结果末尾有可引用的原话、改名与取消记录，每页最多 12 条历史资料。查未分配原话用组内 unassigned 的 item 或 priorSchedule、timeReview 的 changedIn 作 query。用 unresolved 的完整 text 作 query 可核对 reference.context 中的改口。工作 id 用于控制，旧话不能用来执行。",
  input_schema: { type: "object", additionalProperties: false, properties: {
    history: { type: "string", enum: ["retired"], description: "查曾经给过、后来撤掉或改掉的原条件。必须用本人本轮的旧名、现名或条件片段作 query，不传 inventory。只供回顾，不能用于办理。" },
    inventory: { type: "string", enum: ["all", "pending"], description: "all 统计所有未办结委托（含暂停、接手等并分别计数），pending 统计待补充、改动待核对和条件已暂存，暂存不表示还缺时间。按全部页面统计，省略 offset。如附 query，只匹配现标题中含该本人本轮原话的委托。已设提醒另查 list_reminders。" },
    query: { type: "string" }, offset: { type: "integer", minimum: 0 },
  } },
};

export const manageWork: ToolDef = {
  name: "control_work",
  description: "按本人指示控制一个未办项。使用该项 source 的 id 和 version。本人明确撤回未决更正或已明确该项不适用某个 unassigned 条件时用 keep，带 unresolved 中的 item 和 text。不会自动补办。",
  input_schema: { type: "object", additionalProperties: false, required: ["id", "version", "op"], properties: {
    ...source.properties, op: { type: "string", enum: ["pause","resume","takeover","cancel","keep"] },
    item: { type: "string", description: "仅 keep 使用，待定片段来源 item" },
    basis: { type: "string", minLength: 1, maxLength: 500, description: "排除 unassigned 时必填本人本轮的原话依据，只对所选事项生效。" },
    text: { type: "string", description: "仅 keep 使用，同一轮有多个待定片段时必填原文" },
    conditions: heldConditions,
  } },
};

export const updateWork: ToolDef = {
  name: "update_work",
  description: "逐项保存未办委托的改口、条件或独立新增。每项必须明确 source。以前未决的改动先在这里确定，再按返回的 pending 取最新版本办理。丢弃未提交提案，不安排提醒或发送，也不结束交流。",
  input_schema: { type: "object", additionalProperties: false, required: ["parts"], properties: {
    parts: { ...parts, minItems: 1, items: { ...parts.items, required: [...parts.items.required, "source"] } },
  } },
};

export const clarify: ToolDef = {
  name: "ask_owner",
  description: "按需选择缺少的信息、引用本人原话或提供可核实选项。无需写问句。只有 parts 或接续时保存条件，丢弃未提交提案并结束交流。",
  input_schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      need, parts, continuation, mode,
      focus: { type: "string", minLength: 1, maxLength: 60, description: "要追问的焦点，摘录本人本轮或待补事项中的简短连续原文。" },
      options: { type: "array", minItems: 2, maxItems: 4, items: { type: "string" },
        description: "按提问顺序列出本人原话中的短语。问会话或收件人时只填获准会话 key，也可沿用 parts 中候选的顺序。" },
    },
  },
};

export const dismiss: ToolDef = {
  name: "dismiss_request",
  description: "本人明确放弃待补充委托时，用当前组编号和要放下的各项 source。已落实的事务和已有草稿需另行处理。",
  input_schema: { type: "object", additionalProperties: false, required: ["target"], properties: {
    target, source: { description: "组内有多项时必填。单项复制该项 source，多项传数组，整组放弃也要逐项列明。",
      anyOf: [source, { type: "array", minItems: 1, maxItems: 16, items: source }] },
  } },
};

export function object(input: unknown): input is Record<string, unknown> {
  return !!input && typeof input === "object" && !Array.isArray(input);
}

const fields = (x: Record<string, unknown>, ...allowed: string[]) => Object.keys(x).every(k => allowed.includes(k));
const value = (x: unknown, limit = 240): x is string => typeof x === "string" && !!x.trim() && x.length <= limit;
const at = (x: unknown): x is string => typeof x === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(x);

function isReport(x: unknown): x is Report {
  if (object(x) && x.when === "completion") {
    if (!value(x.condition, 1000)) throw new Error("请在 report.condition 中逐字摘录本人本轮对这项通知的完整条件，不含其他事项。");
    return fields(x, "when", "condition", "append") && (x.append === undefined || typeof x.append === "boolean");
  }
  return object(x) && fields(x, "at", "when") && at(x.at) &&
    (x.when === "report" || x.when === "noReply" || x.when === "noResult");
}

const appointmentRef = (r: Record<string, unknown>) =>
  value(r.target) && typeof r.version === "number" && Number.isSafeInteger(r.version) && r.version > 0;

export function isTimeBasis(x: unknown): x is ScheduleDecision["basis"] {
  return Array.isArray(x) && x.length > 0 && x.length <= 12 && x.every(c => object(c) &&
    fields(c, "item", "authored") && (c.item === undefined ? value(c.authored, 500) :
      value(c.item, 128) && value(c.authored, 12_000)));
}

function isLife(x: unknown): x is LifeOperation {
  if (!object(x)) return false;
  switch (x.op) {
    case "reminder":
    case "todo":
      return fields(x, "op", "text", "at", "source", "retain", "addition", "basis", "resume") &&
        (x.resume === undefined || value(x.resume, 2000)) &&
        (x.basis === undefined || (x.at !== undefined && isTimeBasis(x.basis))) &&
        (x.source === undefined || isSourceChoice(x.source)) && isAppointmentChoice(x) &&
        value(x.text, 500) && ((x.op === "todo" && x.at === undefined) || at(x.at));
    case "edit":
      return fields(x, "op", "target", "version", "text", "at", "basis") && appointmentRef(x) && value(x.text, 500) &&
        (x.basis === undefined || (x.at !== undefined && isTimeBasis(x.basis))) &&
        (x.at === undefined || at(x.at));
    case "reschedule":
      return fields(x, "op", "target", "version", "at", "basis") && appointmentRef(x) && at(x.at) &&
        (x.basis === undefined || isTimeBasis(x.basis));
    case "cancel":
    case "done":
    case "pause":
    case "resume":
      return fields(x, "op", "target", "version") && appointmentRef(x);
    default:
      return false;
  }
}

export function draftControl(x: unknown): DraftControl {
  if (!object(x) || !fields(x, "op", "target") || !value(x.target) ||
      (x.op !== "pause" && x.op !== "cancel" && x.op !== "resume"))
    throw new Error("请指定草稿的有效版本和操作。");
  return { op: x.op, target: x.target };
}

function draftScope(input: Record<string, unknown>) {
  const { instruction, apart, resume } = input;
  if (instruction === undefined) return apart === undefined && resume === undefined;
  return input.message === undefined && value(instruction, 2000) && (resume === undefined || value(resume, 2000)) &&
    (apart === undefined || validApart(apart));
}

export function proposal(input: Record<string, unknown>): PersonalProposal | undefined {
  if (!fields(input, "work", "revision", "life", "quietUntil", "briefing", "continuation")) return;
  if (input.continuation !== undefined && !value(input.continuation)) return;
  const { work, revision, life, quietUntil, briefing } = input;
  const orders = Array.isArray(work) ? work : work === undefined ? [] : [work];
  if ((work !== undefined && !orders.length) || orders.length > 4) return;
  for (const order of orders) {
    if (revision !== undefined || !object(order) || !fields(order, "ref", "image", "message", "instruction", "apart", "resume", "report", "source", "reference", "separate") ||
      (order.separate !== undefined && ((!order.message && !order.instruction) || !object(order.separate) ||
        !fields(order.separate, "snapshot", "request") || !value(order.separate.snapshot) || !value(order.separate.request, 2000))) ||
      (order.image !== undefined && (!order.message || !value(order.image, 24))) ||
      (order.reference !== undefined && (!order.instruction || !isConversationReference(order.reference))) ||
      (order.source !== undefined && (!isSourceChoice(order.source) || (!order.message && !order.instruction))) ||
      !value(order.ref, 240) || (order.message !== undefined && !value(order.message, 4000)) ||
      !draftScope(order) ||
      (order.report !== undefined && !isReport(order.report))) return;
  }
  if (revision !== undefined) {
    if (!object(revision) || !value(revision.target)) return;
    if (revision.op !== undefined) draftControl(revision);
    else if (!fields(revision, "target", "message", "instruction", "apart", "resume", "report", "source", "reference") ||
      (revision.reference !== undefined && (!revision.instruction || !isConversationReference(revision.reference))) ||
      (revision.source !== undefined && (!isSourceChoice(revision.source) || (!revision.message && !revision.instruction))) ||
      (revision.message === undefined && revision.instruction === undefined && revision.report === undefined) ||
      !draftScope(revision) ||
      (revision.message !== undefined && !value(revision.message, 4000)) ||
      (revision.report !== undefined && revision.report !== null && !isReport(revision.report))) return;
  }
  if (life !== undefined && (!Array.isArray(life) || !life.length || life.length > 12 || !life.every(isLife))) return;
  if (quietUntil !== undefined && quietUntil !== null && !at(quietUntil)) return;
  if (briefing !== undefined && briefing !== null &&
    (typeof briefing !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(briefing))) return;
  if (!work && !revision && !life && quietUntil === undefined && briefing === undefined) return;
  return input as PersonalProposal;
}

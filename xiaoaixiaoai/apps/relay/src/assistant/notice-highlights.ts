import type { NoticeVerdict } from "@xiaoaixiaoai/protocol";

export const VERDICT_META: Record<NoticeVerdict, { title: string; stage: string }> = {
  ok: { title: "已跑通", stage: "已跑通" },
  partial: { title: "部分完成", stage: "部分完成" },
  review: { title: "待验收", stage: "待验收" },
  working: { title: "阶段进展", stage: "阶段进展" },
  decide: { title: "等你拍板", stage: "等你拍板" },
  failed: { title: "报错卡住", stage: "报错卡住" },
  quota: { title: "限流停机", stage: "限流停机" },
  stopped: { title: "中途停下", stage: "中途停下" },
};

import type { Notice } from "@xiaoaixiaoai/protocol";

export function allowedInQuiet(n: Pick<Notice, "kind" | "verdict">): boolean {
  return n.kind === "reminder" || n.kind === "blocked" || n.verdict === "decide" || n.verdict === "failed";
}

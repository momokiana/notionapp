import {
  DSH_DIRECTORY_SEARCH_LIMIT, isRuntimeId, RUNTIME_SESSION_TEXT_LIMIT, type DshDirectoryReply,
} from "@xiaoaixiaoai/protocol";

export function validDirectorySearch(title: string) {
  return title.length <= DSH_DIRECTORY_SEARCH_LIMIT && !/[\p{Cc}\p{Cf}\uD800-\uDFFF]/u.test(title);
}

export function validRuntimeInput(text: string) {
  return !!text.trim() && text.length <= RUNTIME_SESSION_TEXT_LIMIT && !/[\0\uD800-\uDFFF]/u.test(text);
}

/** A search result alone never selects a recipient. Recheck the explicitly
 * selected project/session against the host's exact response. */
export function writableDshTarget(reply: DshDirectoryReply | undefined, target: { projectId: string; sessionId: string }) {
  if (reply?.view !== "exact" || (reply.runtime && reply.runtime !== "dsh") ||
      !isRuntimeId(target.sessionId) || !isRuntimeId(target.projectId)) return;
  const matches = reply.entries.filter(e => e.session.id === target.sessionId);
  const entry = matches[0];
  if (matches.length === 1 && entry?.project.id === target.projectId &&
      (!entry.runtime || entry.runtime === "dsh") && (!entry.project.runtime || entry.project.runtime === "dsh") &&
      entry.archived === false && entry.session.canSend === true) return entry;
}

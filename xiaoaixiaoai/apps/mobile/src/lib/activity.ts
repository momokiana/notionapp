import type { Activity } from "../../../../packages/protocol/src/activity.ts";
export * from "../../../../packages/protocol/src/activity.ts";

export function activityLink({ kind, id, watchId }: Pick<Activity, "kind" | "id" | "watchId">) {
  if (watchId) return { pathname: "/progress" as const, params: { kind: "watch", id: watchId } };
  return kind === "agenda" ? { pathname: "/affairs" as const, params: { affair: id } }
    : { pathname: "/progress" as const, params: { kind, id } };
}

import { Alert, Pressable, View } from "react-native";
import { Button, Text } from "react-native-paper";
import { router } from "expo-router";
import type { Affair, AffairCommand } from "@xiaoaixiaoai/protocol";
import { usePalette } from "../../theme/theme";
import { fonts } from "../../theme/tokens";
import { useAssistant } from "../../lib/assistant";
import { useLive } from "../../lib/store";
import { awaitingReceipt, followLink } from "../../lib/inbox";
import { followSchedule, openAffair, shortTime } from "../../lib/agenda";
import { CuteIcon } from "../icons";

const stateText = {
  waiting: "跟进中",
  replied: "有回信",
  paused: "已暂停",
  done: "已结束",
  cancelled: "已收回",
  decision: "等你决定",
};
export function AgendaEntry({
  a,
  now,
  busy,
  act,
  edit,
  expanded,
  onToggle,
  timed,
}: {
  a: Affair;
  now: number;
  busy: boolean;
  act: (command: AffairCommand) => void;
  edit: () => void;
  expanded: boolean;
  onToggle: () => void;
  timed?: boolean;
}) {
  const p = usePalette();
  const done = !openAffair(a),
    follow = a.kind === "follow",
    decision = a.state === "decision",
    paused = a.state === "paused";
  const checking = awaitingReceipt(a);
  const device = a.origin?.device ?? a.agent?.split("/")[0] ?? "";
  const target = useLive((s) => s.agents[device]?.find((row) => row.key === a.agent));
  const link = followLink(a, target);
  const detail = () => {
    const current = useAssistant.getState().affairs.find((f) => f.id === a.id);
    const live = useLive.getState().agents[device]?.find((row) => row.key === a.agent);
    const latest = current && followLink(current, live);
    if (!latest || latest.params.agent !== link?.params.agent || latest.params.session !== link.params.session ||
        latest.params.event !== link.params.event) {
      Alert.alert("跟进有变化", "请先核对最新进展和原会话。");
      return;
    }
    router.push({ pathname: "/conversation", params: latest.params });
  };
  const when = a.dueAt && !follow && !timed ? shortTime(a.dueAt, now) : "";
  const sub = follow
    ? [a.target?.startsWith(a.project + " · ") ? undefined : a.project, a.target]
        .filter(Boolean)
        .filter((s, i, v) => v.indexOf(s) === i)
        .join(" · ")
    : "";
  const status = follow
    ? paused && a.takeover ? "电脑已接手" : checking && !paused ? "待核对接收" : stateText[a.state]
    : done
      ? a.kind === "reminder" && a.reportedAt
        ? "已提醒"
        : stateText[a.state]
      : paused
        ? "已暂停"
        : a.kind === "todo"
          ? "待办"
          : "提醒";
  const title = a.text === "观察原会话，等明确结论或需要决定的问题" && sub ? sub : a.text;
  const agreement = followSchedule(a, now);
  const reached = timed && !!a.dueAt && a.dueAt <= now;
  const showStatus = follow || paused || done || decision || !!when || (timed && (expanded || a.kind === "todo" || reached));
  const resume = () => {
    if (paused && a.takeover)
      Alert.alert("从现在继续观察？", "电脑上已有新一轮对话。我会从最新原话开始观察，只看以后的更新。", [
        { text: "返回", style: "cancel" },
        { text: "继续观察", onPress: () => act({ op: "resume", id: a.id }) },
      ]);
    else act({ op: paused ? "resume" : "pause", id: a.id });
  };
  const finish = () => {
    if (!follow) return act({ op: "done", id: a.id });
    Alert.alert("结束这次跟进？", "我会停止查看和汇报。电脑上的会话、待答问题和运行状态都不会改变。", [
      { text: "返回", style: "cancel" },
      { text: "结束跟进", onPress: () => act({ op: "done", id: a.id }) },
    ]);
  };
  return (
    <View>
      <Pressable
        onPress={onToggle}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        style={({ pressed }) => ({ minHeight: 52, paddingVertical: 14, flexDirection: "row", gap: 12, opacity: pressed ? 0.62 : 1 })}
      >
        {timed && a.dueAt ? (
          <Text style={{ fontSize: 17, lineHeight: 24, color: p.accentText, fontFamily: fonts.bodyBold,
            fontVariant: ["tabular-nums"] }}>{shortTime(a.dueAt, now)}</Text>
        ) : <View style={{ paddingTop: 2 }}>
          <CuteIcon
            name={
              done
                ? "check"
                : decision
                  ? "alert"
                  : paused
                    ? "pause"
                    : follow
                      ? "chat"
                      : a.kind === "todo"
                        ? "review"
                        : "bell"
            }
            size={21}
            color={decision ? p.error : done ? p.faint : follow ? p.skyText : p.accentText}
            strokeWidth={1.8}
          />
        </View>}
        <View style={{ flex: 1, gap: 4 }}>
          <Text
            selectable={expanded}
            numberOfLines={expanded ? undefined : 3}
            style={{ fontSize: 17, fontFamily: fonts.bodyBold, color: done ? p.muted : p.ink, lineHeight: 24 }}
          >
            {title}
          </Text>
          {showStatus ? (
            <Text
              numberOfLines={expanded ? undefined : 2}
              style={{
                color: decision ? p.error : follow ? p.skyText : p.muted,
                fontSize: 14,
                lineHeight: 21,
                fontFamily: fonts.bodySemi,
              }}
            >
              {when ? when + " · " : ""}
              {reached ? "已到时间 · " : ""}{status}
              {sub && title !== sub ? " · " + sub : ""}
            </Text>
          ) : null}
          {agreement ? (
            <Text style={{ color: paused || done ? p.muted : p.skyText, fontSize: 14, lineHeight: 21 }}>{agreement}</Text>
          ) : null}
          {!!(a.problem || a.latest) ? (
            <Text
              selectable={expanded}
              numberOfLines={expanded ? undefined : 2}
              style={{ fontSize: 14, color: a.problem && !checking ? p.error : p.muted, lineHeight: 21 }}
            >
              {a.problem || a.latest}
            </Text>
          ) : null}
          {expanded && follow ? (
            <Text style={{ fontSize: 13, color: p.muted, lineHeight: 20 }}>
              {[
                checking ? "只查回执，不重复发送" : a.actionId ? "代发后跟进" : "只观察",
                a.takeover ? "继续后从新一轮开始观察" : "",
                a.nextCheck && !done && !paused
                  ? a.nextCheck <= now
                    ? "即将核对"
                    : "下次核对 " + shortTime(a.nextCheck, now)
                  : "",
              ]
                .filter(Boolean)
                .join(" · ")}
            </Text>
          ) : null}
        </View>
        <View style={{ paddingTop: 4 }}>
          <CuteIcon name={expanded ? "chevronDown" : "chevronRight"} color={p.faint} size={16} />
        </View>
      </Pressable>
      {expanded || decision ? (
        <View
          style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", paddingBottom: 6 }}
        >
          {link ? (
            <Button compact onPress={detail} textColor={p.skyText}>
              {link.label}
            </Button>
          ) : follow ? (
            <Text style={{ fontSize: 13, color: p.muted }}>原会话暂时无法核对</Text>
          ) : null}
          {!done && expanded ? (
            <>
              <Button compact onPress={edit} disabled={busy}>
                {a.dueAt ? "改期" : follow ? "约汇报" : "加提醒"}
              </Button>
              <Button compact onPress={resume} disabled={busy}>
                {paused ? a.takeover ? "继续观察" : "继续" : "暂停"}
              </Button>
              <Button compact onPress={finish} disabled={busy}>
                {follow ? "结束跟进" : "完成"}
              </Button>
              <Button
                compact
                disabled={busy}
                textColor={p.muted}
                onPress={() =>
                  Alert.alert("收回这件事？", checking ? "我会停止跟进。电脑上已经提交的请求仍可能送达。" : "收回后将停止这条事务的提醒。已经发出的原文会保留。", [
                    { text: "返回", style: "cancel" },
                    { text: "收回", onPress: () => act({ op: "cancel", id: a.id }) },
                  ])
                }
              >
                收回
              </Button>
            </>
          ) : a.state === "done" && a.kind === "reminder" ? (
            <>
              <Button
                compact
                disabled={busy}
                onPress={() => act({ op: "reschedule", id: a.id, dueAt: Date.now() + 10 * 60000 })}
              >
                10 分钟后再提醒
              </Button>
              <Button compact onPress={edit} disabled={busy}>
                改期
              </Button>
            </>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

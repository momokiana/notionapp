import { ScrollView, View } from "react-native";
import { List, ProgressBar, Text } from "react-native-paper";
import { type Agent } from "@xiaoaixiaoai/protocol";
import { useLive } from "../../lib/store";
import { compactNum, money, quotaWindowText, relTime, shortPath } from "../../lib/format";
import { harnessLook } from "../../lib/harness";
import { usePalette } from "../../theme/theme";
import { agentStatusLabel, fonts, radius, space, statusColors } from "../../theme/tokens";

export function InfoView({ agent, bottomInset }: { agent: Agent; bottomInset: number }) {
  const p = usePalette();
  const device = useLive((s) => s.devices[agent.deviceId]);
  const look = harnessLook(agent.harness, agent.isShell);
  const ratio = agent.contextTokens && agent.contextLimit ? agent.contextTokens / agent.contextLimit : null;
  const quota = agent.modelQuota;
  const windows = quota?.available ? [quota.primary, quota.secondary].filter((w): w is NonNullable<typeof w> => Boolean(w)) : [];
  const barColor = (pct: number) => (pct <= 15 ? p.error : pct <= 40 ? "#D97706" : statusColors("working", p.dark).fg);
  const row = (title: string, value: string | undefined | null, icon: string, mono = false) =>
    value ? (
      <List.Item
        key={title}
        title={title}
        description={value}
        descriptionNumberOfLines={3}
        titleStyle={{ fontSize: 13, color: p.muted }}
        descriptionStyle={{ fontSize: 15, color: p.ink, fontFamily: mono ? fonts.mono : fonts.body }}
        left={(props) => <List.Icon {...props} color={p.muted} icon={icon} />}
      />
    ) : null;
  return (
    <ScrollView contentContainerStyle={{ padding: space.lg, paddingBottom: bottomInset + space.xxl, gap: space.md }}>
      {quota ? (
        <View style={{ backgroundColor: p.surface, borderRadius: radius.card, padding: space.lg, gap: space.sm }}>
          <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: space.sm }}>
            <Text style={{ fontFamily: fonts.bodyBold, color: p.ink }}>模型与剩余额度</Text>
            {quota.plan ? (
              <View style={{ backgroundColor: p.lavenderContainer, borderRadius: radius.pill, paddingHorizontal: 8, paddingVertical: 2 }}>
                <Text style={{ fontSize: 11.5, fontFamily: fonts.bodySemi, color: p.ink }}>{quota.plan}</Text>
              </View>
            ) : null}
          </View>
          {agent.model ? <Text style={{ fontSize: 14, color: p.ink, fontFamily: fonts.mono }}>{agent.model}</Text> : null}
          {quota.available ? (
            <View style={{ gap: space.sm }}>
              {windows.map((w, i) => (
                <View key={i} style={{ gap: 4 }}>
                  <View style={{ flexDirection: "row", justifyContent: "space-between", gap: space.sm }}>
                    <Text style={{ fontSize: 13, color: p.muted }}>{quotaWindowText(w)}</Text>
                    <Text style={{ fontSize: 13, fontFamily: fonts.bodyBold, color: barColor(w.remainingPercent) }}>
                      {Math.round(w.remainingPercent)}%
                    </Text>
                  </View>
                  <ProgressBar
                    progress={Math.max(0, Math.min(1, w.remainingPercent / 100))}
                    color={barColor(w.remainingPercent)}
                    style={{ height: 8, borderRadius: 4, backgroundColor: p.surface3 }}
                  />
                </View>
              ))}
              {quota.balance ? <Text style={{ fontSize: 13, color: p.muted }}>账户可用余额 / Credits：{quota.balance}</Text> : null}
            </View>
          ) : (
            <Text style={{ fontSize: 13, color: p.muted }}>{quota.note ?? "该程序暂未向本机开放模型剩余配额接口"}</Text>
          )}
        </View>
      ) : null}
      {ratio != null ? (
        <View style={{ backgroundColor: p.surface, borderRadius: radius.card, padding: space.lg, gap: space.sm }}>
          <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
            <Text style={{ fontFamily: fonts.bodyBold, color: p.ink }}>上下文用量</Text>
            <Text style={{ color: p.muted }}>
              {compactNum(agent.contextTokens)} / {compactNum(agent.contextLimit)}
            </Text>
          </View>
          <ProgressBar progress={Math.min(1, ratio)} color={ratio > 0.8 ? p.error : p.lavender} style={{ height: 8, borderRadius: 4, backgroundColor: p.surface3 }} />
        </View>
      ) : null}
      <View style={{ backgroundColor: p.surface, borderRadius: radius.card, overflow: "hidden", paddingVertical: space.xs }}>
        {row("状态", `${agentStatusLabel(agent)} · ${relTime(agent.statusSince ?? agent.updatedAt)}`, "pulse")}
        {row("程序", look.label, "robot-outline")}
        {row("所在电脑", device?.name ?? agent.deviceId, "laptop")}
        {row("位置", agent.where, "tab")}
        {row("目录", shortPath(agent.cwd), "folder-outline", true)}
        {row("模型", agent.model, "brain")}
        {row("花费", money(agent.costUsd), "cash")}
        {row("轮次", agent.turn ? `第 ${agent.turn} 轮` : null, "counter")}
        {row("会话", agent.sessionKey, "message-text-outline", true)}
        {row(agent.source === "runtime" ? "来源" : "终端地址", `${agent.source}:${agent.localId}`, "console", true)}
      </View>
    </ScrollView>
  );
}

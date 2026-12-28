import { useState } from "react";
import { ScrollView, View } from "react-native";
import { ActivityIndicator, Button, Dialog, Portal, Text, TextInput } from "react-native-paper";
import { useQuery } from "@tanstack/react-query";
import { canReplyToAgent, latestAgentTurn, matchesSentMessage, parseAgentKey, type AssistantItem } from "@xiaoaixiaoai/protocol";
import { prepareAssistantReply, useAssistant } from "../lib/assistant";
import { call } from "../lib/relay";
import { useLive } from "../lib/store";
import { agentTitle } from "../lib/format";
import { agentCardLink } from "../lib/inbox";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";

export function AgentReplyDialog({ item, onDismiss, onPrepared }: {
  item: AssistantItem;
  onDismiss: () => void;
  onPrepared: () => void;
}) {
  const p = usePalette();
  const name = useAssistant((s) => s.name);
  const key = item.notice?.agent ?? item.action?.agent ?? "";
  const device = parseAgentKey(key)?.deviceId ?? "";
  const agent = useLive((s) => s.agents[device]?.find((a) => a.key === key));
  const computer = useLive((s) => s.devices[device]);
  const online = useLive((s) => s.link === "online") && computer?.online;
  const [instruction, setInstruction] = useState("");
  const [drafting, setDrafting] = useState(false);
  const [error, setError] = useState("");
  const same = !!item.agentSessionKey && agent?.sessionKey === item.agentSessionKey;
  // Read only on demand. Never show a cached exchange from a different session or silently
  // replace the text the person is answering while they compose.
  const q = useQuery({
    queryKey: ["assistant-exchange", key, item.agentSessionKey, item.id],
    queryFn: () => call(device, "session.events", { agent: key, limit: 60 }),
    enabled: !!online && same,
    retry: false,
    gcTime: 0,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  });
  const page = q.data;
  const turn = latestAgentTurn(page?.events ?? []);
  const target = agentCardLink(item, agent, useAssistant(s => s.affairs));
  const matched = !!target?.canDraft && !!target.params?.event && target.params.event === turn.reply?.id &&
    (!item.action || matchesSentMessage(item.action, turn.asked));
  const { asked, reply } = matched ? turn : { asked: undefined, reply: undefined };
  const unavailable = !online ? "电脑未连接，请联网后再查看。"
    : !same || (page && page.sessionKey !== item.agentSessionKey) || (asked && asked.session !== item.agentSessionKey) ||
      (reply && reply.session !== item.agentSessionKey) ? "原会话已关闭或切换。"
    : q.error?.message;
  const reason = !matched ? "最新对话还没对上这条消息。稍后刷新，或打开会话核对。"
    : agent?.canSend === false || page?.canSend === false ? "当前会话仅可查看。"
    : agent?.status === "blocked" || page?.pendingQuestions?.length ? "有待确认的操作，请打开会话处理。"
    : agent && !canReplyToAgent(agent) ? "等这一轮结束，再刷新查看结果。"
    : !reply ? "还没看到这一轮的回复。"
    : reply.truncated ? "原话不完整，请打开会话查看。" : "";

  async function prepare() {
    if (!reply || !instruction.trim() || drafting || reason || unavailable) return;
    setDrafting(true);
    setError("");
    try {
      await prepareAssistantReply({ itemId: item.id, replyId: reply.id, instruction: instruction.trim() });
      onPrepared();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setDrafting(false);
    }
  }

  return (
    <Portal>
      <Dialog visible dismissable={!drafting} onDismiss={onDismiss} style={{ maxHeight: "88%", backgroundColor: p.surface, borderRadius: radius.xl }}>
        <Dialog.Title numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 17 }}>
          {agent && same ? agentTitle(agent) : "最近对话"}
        </Dialog.Title>
        <Dialog.ScrollArea style={{ paddingHorizontal: space.lg, flexShrink: 1 }}>
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingVertical: space.md, gap: space.sm }}>
            {unavailable ? <Text style={{ color: p.error }}>{unavailable}</Text> : q.isFetching ? <ActivityIndicator /> : (
              <>
                {asked ? (
                  <View style={{ padding: space.sm, gap: 3, borderRadius: radius.sm, backgroundColor: p.surface2 }}>
                    <Text style={{ color: p.muted, fontSize: 12 }}>上次交代</Text>
                    <Text selectable style={{ color: p.ink, lineHeight: 20 }}>{asked.text}</Text>
                  </View>
                ) : null}
                {reply ? (
                  <>
                    <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 12 }}>
                      {computer?.name} · Agent 原话 · {new Date(reply.ts).toLocaleString("zh-CN")}
                    </Text>
                    <Text selectable style={{ color: p.ink, fontSize: 15, lineHeight: 22 }}>{reply.text}</Text>
                  </>
                ) : null}
                {reason ? <Text style={{ color: p.muted }}>{reason}</Text> : (
                  <>
                    <TextInput mode="outlined" label={`让${name}怎么回？`} placeholder="比如：按第二个方案继续，先别发布"
                      multiline maxLength={2000} value={instruction} onChangeText={setInstruction} disabled={drafting}
                      style={{ backgroundColor: p.surface, maxHeight: 128 }} />
                    <Text style={{ color: p.muted, fontSize: 12 }}>助理会参考上面的对话拟稿。确认后才会发给这个 Agent，并跟进结果。</Text>
                  </>
                )}
                {error ? <Text style={{ color: p.error }}>{error}</Text> : null}
              </>
            )}
          </ScrollView>
        </Dialog.ScrollArea>
        <Dialog.Actions>
          <Button disabled={drafting} onPress={onDismiss}>关闭</Button>
          <Button disabled={drafting || q.isFetching || !same || !online} onPress={() => { setError(""); void q.refetch(); }}>刷新</Button>
          {!reason && !unavailable && !q.isFetching ? (
            <Button mode="contained" loading={drafting} disabled={drafting || !instruction.trim()} onPress={() => void prepare()}>拟回复</Button>
          ) : null}
        </Dialog.Actions>
      </Dialog>
    </Portal>
  );
}

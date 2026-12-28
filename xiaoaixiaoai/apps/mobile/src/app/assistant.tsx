import { useCallback, useState } from "react";
import { ScrollView, View } from "react-native";
import { Button, Text } from "react-native-paper";
import { Redirect, router, Stack, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { BriefBody, DeskTitle } from "../components/Secretary";
import { Card, PageBackground } from "../components/ui";
import { loadAssistant, useAssistant } from "../lib/assistant";
import { openedBrief } from "../lib/inbox";
import { usePalette } from "../theme/theme";

/** Keep existing app links. Only a notification with a known snapshot has a detail view. */
export default function AssistantLink() {
  const { notice } = useLocalSearchParams<{ notice?: string }>();
  if (!notice || typeof notice !== "string") return <Redirect href="/" />;
  return <Report key={notice} id={notice} />;
}

function reportTime(ts: number) {
  const d = new Date(ts);
  const two = (v: number) => String(v).padStart(2, "0");
  return `${d.getMonth() + 1}月${d.getDate()}日 ${two(d.getHours())}:${two(d.getMinutes())}`;
}

function Report({ id }: { id: string }) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const [checking, setChecking] = useState(true);
  const item = useAssistant((s) => openedBrief(s.items, id));
  const error = useAssistant((s) => s.error);
  const refresh = useCallback(() => {
    setChecking(true);
    void loadAssistant().finally(() => setChecking(false));
  }, []);
  useFocusEffect(refresh);
  const n = item?.notice;
  return (
    <PageBackground>
      <Stack.Screen options={{ headerShown: true, title: "爱弥斯" }} />
      <ScrollView contentContainerStyle={{ padding: 16, gap: 14, paddingBottom: insets.bottom + 24 }}>
        <DeskTitle title={n?.service === "digest" ? "进展汇总" : n ? "项目简报" : "消息记录"} />
        {n && item ? (
          <View style={{ gap: 10 }}>
            <Text style={{ color: p.muted, fontSize: 14 }}>
              {reportTime(n.ts)} · {n.title}
            </Text>
            <Card style={{ padding: 16, gap: 12 }}>
              <BriefBody text={item.text} sources={item.sources ?? []} />
            </Card>
          </View>
        ) : (
          <View style={{ gap: 8 }}>
            <Text accessibilityLiveRegion="polite" style={{ color: p.ink, fontSize: 16, lineHeight: 24 }}>
              {checking
                ? "我在找这份汇总…"
                : error
                  ? "暂时没能取到这份汇总。连上中转后再试一次。"
                  : "最近的聊天里找不到这份汇总了。你还可以在消息里查看各项目的原话。"}
            </Text>
            {!checking ? <Button onPress={refresh}>重新查看</Button> : null}
          </View>
        )}
        <View style={{ flexDirection: "row", justifyContent: "center", gap: 12 }}>
          <Button onPress={() => router.replace("/messages")}>查看消息</Button>
          <Button mode="contained" onPress={() => router.replace("/")}>
            和爱弥斯聊聊
          </Button>
        </View>
      </ScrollView>
    </PageBackground>
  );
}

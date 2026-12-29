import { useCallback, useState } from "react";
import { ScrollView, View } from "react-native";
import { Button, Text } from "react-native-paper";
import { Redirect, router, Stack, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { DeskTitle } from "../components/Secretary";
import { PageBackground } from "../components/ui";
import { loadAssistant, useAssistant } from "../lib/assistant";
import { openedBrief } from "../lib/inbox";
import { usePalette } from "../theme/theme";

/** Keep existing app links. Only a notification with a known snapshot has a detail view. */
export default function AssistantLink() {
  const { notice } = useLocalSearchParams<{ notice?: string }>();
  if (!notice || typeof notice !== "string") return <Redirect href="/" />;
  return <Report key={notice} id={notice} />;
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
  if (item && !checking && !error) return <Redirect href={{ pathname: "/progress", params: { kind: "notice", id: item.id } }} />;
  return (
    <PageBackground>
      <Stack.Screen options={{ headerShown: true, title: "爱弥斯" }} />
      <ScrollView contentContainerStyle={{ padding: 16, gap: 14, paddingBottom: insets.bottom + 24 }}>
        <DeskTitle title="消息记录" />
        <View style={{ gap: 8 }}>
            <Text accessibilityLiveRegion="polite" style={{ color: p.ink, fontSize: 16, lineHeight: 24 }}>
              {checking
                ? "我在找这份汇总…"
                : error
                  ? "暂时没能取到这份汇总。连上中转后再试一次。"
                  : "最近的动态里找不到这份汇总了。你还可以在原会话里查看各项目的消息。"}
            </Text>
            {!checking ? <Button onPress={refresh}>重新查看</Button> : null}
        </View>
        <View style={{ flexDirection: "row", justifyContent: "center", gap: 12 }}>
          <Button onPress={() => router.replace("/messages")}>查看原会话</Button>
          <Button mode="contained" onPress={() => router.replace("/")}>
            和爱弥斯聊聊
          </Button>
        </View>
      </ScrollView>
    </PageBackground>
  );
}

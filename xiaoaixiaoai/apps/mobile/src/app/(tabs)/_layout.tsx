import { Redirect, Tabs } from "expo-router";
import type { BottomTabBarButtonProps } from "expo-router/js-tabs";
import { Pressable, View } from "react-native";
import { WingHeart } from "../../components/companion/WingHeart";
import { CuteIcon, type CuteIconName } from "../../components/icons";
import { useSettings } from "../../lib/store";
import { Decisions, useDecisionQueue } from "../../lib/attention";
import { useAssistant } from "../../lib/assistant";
import { UpdatePrompt } from "../../components/UpdatePrompt";
import { usePalette } from "../../theme/theme";
import { fonts } from "../../theme/tokens";

function TabIcon({ name, focused, color }: { name: CuteIconName | "heartWing"; focused: boolean; color: string }) {
  const p = usePalette();
  return (
    <View style={{ width: 48, height: 29, alignItems: "center", justifyContent: "center" }}>
      {name === "heartWing" ? <WingHeart focused={focused} color={color} /> :
        <CuteIcon name={name} size={22} color={color} fill={focused ? p.accentContainer : "none"} strokeWidth={2} />}
    </View>
  );
}

function TabButton({
  ref: _ref,
  href: _href,
  android_ripple: _ripple,
  pressColor: _pressColor,
  pressOpacity: _pressOpacity,
  hoverEffect: _hover,
  style,
  children,
  ...rest
}: BottomTabBarButtonProps) {
  return (
    <Pressable {...rest} style={({ pressed }) => [style, { transform: [{ scale: pressed ? 0.94 : 1 }] }]}>
      {children}
    </Pressable>
  );
}

export default function TabsLayout() {
  const p = usePalette();
  const server = useSettings((s) => s.server);
  const decisions = useDecisionQueue();
  // Waiting for a yes/no, plus what the assistant said on its own while this tab was not open.
  const pendingActions = useAssistant((s) => s.items.filter((i) => i.action?.state === "pending").length + s.unread);
  if (!server) return <Redirect href="/connect" />;

  return (
    <Decisions.Provider value={decisions}>
      <Tabs
        screenOptions={{
          headerShown: false,
          tabBarHideOnKeyboard: true,
          tabBarButton: (props) => <TabButton {...props} />,
          tabBarActiveTintColor: p.accentText,
          tabBarInactiveTintColor: p.faint,
          tabBarLabelStyle: { fontFamily: fonts.bodySemi, fontSize: 12, marginTop: -3 },
          tabBarStyle: {
            borderTopWidth: 1,
            borderTopColor: p.divider,
            backgroundColor: p.glass,
            elevation: 0,
          },
        }}
      >
        <Tabs.Screen
          name="index"
          options={{
            title: "爱弥斯",
            tabBarBadge: pendingActions || undefined,
            tabBarBadgeStyle: {
              backgroundColor: p.primary,
              color: p.onPrimary,
              fontFamily: fonts.bodyBold,
              fontSize: 11,
            },
            tabBarIcon: ({ color, focused }) => <TabIcon name="heartWing" focused={focused} color={color as string} />,
          }}
        />
        <Tabs.Screen
          name="messages"
          options={{
            title: "消息",
            tabBarBadge: decisions.size || undefined,
            tabBarBadgeStyle: {
              backgroundColor: p.primary,
              color: p.onPrimary,
              fontFamily: fonts.bodyBold,
              fontSize: 11,
            },
            tabBarIcon: ({ color, focused }) => <TabIcon name="chat" focused={focused} color={color as string} />,
          }}
        />
        <Tabs.Screen
          name="affairs"
          options={{
            title: "事务",
            tabBarIcon: ({ color, focused }) => <TabIcon name="bell" focused={focused} color={color as string} />,
          }}
        />
      </Tabs>
      <UpdatePrompt />
    </Decisions.Provider>
  );
}

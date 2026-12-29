import { useState, type ReactNode } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { Text } from "react-native-paper";
import { Shoreline } from "./companion/OrbitPage";
import { router } from "expo-router";
import type { BriefSource } from "@xiaoaixiaoai/protocol";
import { usePalette } from "../theme/theme";
import { fonts } from "../theme/tokens";
import { CuteIcon, type CuteIconName } from "./icons";
import { sendToAssistant } from "../lib/assistant";

export function DeskTitle({ title, right, back }: { title: string; right?: ReactNode; back?: boolean }) {
  const p = usePalette();
  return (
    <View>
    <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6, minHeight: 48 }}>
      {back ? <DeskAction label="返回" icon="back" iconOnly onPress={() => router.canGoBack() ? router.back() : router.replace("/activity")} /> : null}
      <View style={{ flexGrow: 1 }}>
        <Text accessibilityRole="header" style={{ fontFamily: fonts.cute, fontSize: 30, color: p.ink }}>
          {title}
        </Text>

      </View>
      <View style={{ flexGrow: 1, flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", alignItems: "center", gap: 4 }}>
        {right}
      </View>
    </View>
    <Shoreline />
    </View>
  );
}

export function DeskAction({
  icon,
  label,
  primary,
  onPress,
  disabled,
  iconOnly = false,
}: {
  icon: CuteIconName;
  label: string;
  primary?: boolean;
  onPress: () => void;
  disabled?: boolean;
  iconOnly?: boolean;
}) {
  const p = usePalette();
  const ink = primary ? p.onPrimary : p.ink;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      accessibilityState={{ disabled: !!disabled }}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: 44,
        minWidth: 44,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        paddingHorizontal: iconOnly ? 6 : 12,
        gap: 6,
        borderRadius: 18,
        opacity: disabled ? 0.5 : 1,
        backgroundColor: primary
          ? pressed
            ? p.primaryPressed
            : p.primary
          : pressed
            ? p.accentContainer
            : "transparent",
      })}
    >
      <CuteIcon name={icon} color={ink} size={iconOnly ? 22 : 18} strokeWidth={1.8} />
      {!iconOnly ? <Text style={{ fontFamily: fonts.bodySemi, fontSize: 14, color: ink }}>{label}</Text> : null}
    </Pressable>
  );
}

export function Choices({
  list,
  value,
  onChange,
  label,
}: {
  list: { key: string; title: string }[];
  value: string;
  onChange: (key: string) => void;
  label: string;
}) {
  const p = usePalette();
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      accessibilityLabel={label}
      style={{ flexGrow: 0 }}
      contentContainerStyle={{ gap: 6, alignItems: "center" }}
    >
      {list.map((x) => {
        const active = x.key === value;
        return (
          <Pressable
            key={x.key}
            onPress={() => onChange(x.key)}
            accessibilityRole="tab"
            accessibilityState={{ selected: active }}
            style={{ minHeight: 44, justifyContent: "center" }}
          >
            {({ pressed }) => (
              <View
                style={{
                  paddingHorizontal: 11,
                  paddingVertical: 7,
                  borderRadius: 16,
                  backgroundColor: pressed ? p.accentContainer : active ? p.primary : "transparent",
                }}
              >
                <Text
                  style={{
                    fontFamily: active ? fonts.bodyBold : fonts.bodySemi,
                    color: active ? p.onPrimary : p.muted,
                    fontSize: 14,
                  }}
                >
                  {x.title}
                </Text>
              </View>
            )}
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

/** Match only an entire line supplied by the relay. Quoted project text
 * cannot turn itself into a link or redirect to another conversation. */
export function BriefBody({ text, sources, scale = 1 }: { text: string; sources: BriefSource[]; scale?: number }) {
  const p = usePalette();
  const remaining = [...sources];
  const style = { color: p.ink, fontSize: 15.5 * scale, lineHeight: 22 * scale };
  if (!sources.some((s) => s.line))
    return (
      <>
        <Text selectable style={style}>
          {text}
        </Text>
        <OriginalLinks sources={sources} />
      </>
    );
  const lines = text.split("\n").map((line, index) => {
    const match = remaining.findIndex((s) => s.line === line && line.startsWith(s.label + " · "));
    if (match === -1)
      return (
        <Text key={index} selectable style={style}>
          {line}
        </Text>
      );
    const s = remaining.splice(match, 1)[0]!;
    const body = line.slice(s.label.length + 3);
    return (
      <Pressable
        key={index}
        accessibilityRole="button"
        accessibilityLabel={line + "，查看原话"}
        onPress={() =>
          router.push({
            pathname: "/conversation",
            params: { agent: s.agent, session: s.session, event: s.event ?? "" },
          })
        }
        style={({ pressed }) => ({
          borderTopWidth: 1,
          borderColor: p.divider,
          paddingVertical: 9,
          gap: 4,
          backgroundColor: pressed ? p.skyContainer : "transparent",
        })}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
          <Text style={{ ...style, fontFamily: fonts.bodyBold, flex: 1 }}>{s.label}</Text>
          <Text style={{ color: p.skyText, fontSize: 13 * scale }}>原话</Text>
          <CuteIcon name="chevronRight" color={p.skyText} size={15} />
        </View>
        <Text style={{ color: p.ink, fontSize: 14.5 * scale, lineHeight: 21 * scale }}>
          {body.startsWith("等你决定") ? (
            <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold }}>等你决定</Text>
          ) : null}
          {body.startsWith("等你决定") ? body.slice(4) : body}
        </Text>
      </Pressable>
    );
  });
  return (
    <View style={{ gap: 4 }}>
      {lines}
      <OriginalLinks sources={remaining} />
    </View>
  );
}

export function OriginalLinks({ sources }: { sources?: BriefSource[] }) {
  const p = usePalette();
  if (!sources?.length) return null;
  return (
    <View style={{ marginTop: 6 }}>
      {sources.map((s) => (
        <Pressable
          key={JSON.stringify([s.agent, s.session, s.event])}
          accessibilityRole="button"
          accessibilityLabel={`看${s.label}的原话`}
          onPress={() =>
            router.push({
              pathname: "/conversation",
              params: { agent: s.agent, session: s.session, event: s.event ?? "" },
            })
          }
          style={({ pressed }) => ({
            borderTopWidth: 1,
            borderColor: p.divider,
            backgroundColor: pressed ? p.skyContainer : "transparent",
            minHeight: 46,
            flexDirection: "row",
            alignItems: "center",
            paddingVertical: 7,
            gap: 8,
          })}
        >
          <CuteIcon name="chat" color={p.skyText} size={17} strokeWidth={1.8} />
          <Text numberOfLines={2} style={{ flex: 1, fontSize: 14, color: p.ink }}>
            {s.label}
          </Text>
          <Text style={{ fontSize: 13, color: p.skyText }}>原话</Text>
          <CuteIcon name="chevronRight" color={p.skyText} size={15} />
        </Pressable>
      ))}
    </View>
  );
}

export function AskForBrief() {
  const p = usePalette();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ask = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await sendToAssistant("项目简报");
      router.navigate("/");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <View style={{ alignItems: "flex-start" }}>
      <DeskAction icon="review" label={busy ? "核对中" : "看项目简报"} onPress={() => void ask()} disabled={busy} />
      {error ? (
        <Text accessibilityRole="alert" style={{ color: p.error }}>
          {error}
        </Text>
      ) : null}
    </View>
  );
}

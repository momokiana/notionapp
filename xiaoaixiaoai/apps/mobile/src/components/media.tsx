import { useEffect, useState } from "react";
import { Image, Linking, Modal, Pressable, ScrollView, View } from "react-native";
import { ActivityIndicator, Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { ArtworkImage } from "@xiaoaixiaoai/protocol";
import { XiaoaiNative } from "../../modules/xiaoaixiaoai-native";
import { loadToken } from "../lib/auth";
import { useSettings } from "../lib/store";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function ArtworkGallery({
  images,
  onSaved,
  onError,
}: {
  images: ArtworkImage[];
  onSaved?: (msg: string) => void;
  onError?: (msg: string) => void;
}) {
  const p = usePalette();
  const server = useSettings((s) => s.server);
  const deviceId = useSettings((s) => s.deviceId);
  const [credential, setCredential] = useState<{ server: string | null; deviceId: string | null; token: string | null }>();
  const token = credential?.server === server && credential?.deviceId === deviceId ? credential?.token ?? null : null;
  const [active, setActive] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    void loadToken(server, deviceId).then((token) => {
      if (alive) setCredential({ server, deviceId, token });
    });
    return () => {
      alive = false;
    };
  }, [server, deviceId]);

  if (!images.length || !server) return null;

  const sourceFor = (img: ArtworkImage) => ({
    uri: `${server}/v1/media/${encodeURIComponent(img.id)}`,
    ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
  });

  const current = active !== null ? images[active] : undefined;

  async function handleSave(img: ArtworkImage) {
    if (!server || saving) return;
    setSaving(true);
    try {
      const url = `${server}/v1/media/${encodeURIComponent(img.id)}`;
      if (typeof XiaoaiNative?.saveImage === "function") {
        await XiaoaiNative.saveImage(url, token, img.name, img.mime);
        onSaved?.(`已保存 ${img.name} 到相册`);
      } else {
        const dlUrl = token ? `${url}?download=1&token=${encodeURIComponent(token)}` : `${url}?download=1`;
        await Linking.openURL(dlUrl);
      }
    } catch (e) {
      onError?.((e as Error).message || "保存图片失败");
    } finally {
      setSaving(false);
    }
  }

  const single = images.length === 1;

  return (
    <>
      {single ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`查看大图 ${images[0]!.name}`}
          onPress={() => setActive(0)}
          style={{
            borderRadius: radius.md,
            overflow: "hidden",
            borderWidth: 1,
            borderColor: p.divider,
            backgroundColor: p.surface2,
          }}
        >
          <Image source={sourceFor(images[0]!)} style={{ width: "100%", height: 190 }} resizeMode="cover" />
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              paddingHorizontal: space.sm + 2,
              paddingVertical: 6,
              backgroundColor: p.surface,
              borderTopWidth: 1,
              borderTopColor: p.divider,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flex: 1 }}>
              <MaterialCommunityIcons name="image-outline" size={14} color={p.skyText} />
              <Text numberOfLines={1} style={{ flex: 1, color: p.ink, fontSize: 12, fontFamily: fonts.bodySemi }}>
                {images[0]!.name}
              </Text>
            </View>
            <Text style={{ color: p.faint, fontSize: 11 }}>{formatBytes(images[0]!.bytes)}</Text>
          </View>
        </Pressable>
      ) : (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: space.sm }}>
          {images.map((img, idx) => (
            <Pressable
              key={img.id}
              accessibilityRole="button"
              accessibilityLabel={`查看大图 ${img.name}`}
              onPress={() => setActive(idx)}
              style={{
                width: 136,
                borderRadius: radius.md,
                overflow: "hidden",
                borderWidth: 1,
                borderColor: p.divider,
                backgroundColor: p.surface2,
              }}
            >
              <Image source={sourceFor(img)} style={{ width: 136, height: 108 }} resizeMode="cover" />
              <View style={{ paddingHorizontal: 8, paddingVertical: 5, backgroundColor: p.surface, borderTopWidth: 1, borderTopColor: p.divider }}>
                <Text numberOfLines={1} style={{ color: p.ink, fontSize: 11.5, fontFamily: fonts.bodySemi }}>
                  {img.name}
                </Text>
                <Text style={{ color: p.faint, fontSize: 10.5 }}>{formatBytes(img.bytes)}</Text>
              </View>
            </Pressable>
          ))}
        </ScrollView>
      )}

      <Modal visible={!!current} transparent animationType="fade" onRequestClose={() => setActive(null)}>
        <View style={{ flex: 1, backgroundColor: "rgba(10, 14, 24, 0.94)", justifyContent: "space-between", paddingVertical: 38, paddingHorizontal: 16 }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
            <View style={{ flex: 1 }}>
              <Text numberOfLines={1} style={{ color: "#FFFFFF", fontFamily: fonts.bodyBold, fontSize: 15 }}>
                {current?.name}
              </Text>
              {current ? (
                <Text style={{ color: "rgba(255,255,255,0.68)", fontSize: 12 }}>
                  {formatBytes(current.bytes)}
                  {images.length > 1 && active !== null ? ` · ${active + 1} / ${images.length}` : ""}
                </Text>
              ) : null}
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="关闭预览"
              onPress={() => setActive(null)}
              hitSlop={10}
              style={{ width: 38, height: 38, borderRadius: 19, backgroundColor: "rgba(255,255,255,0.14)", alignItems: "center", justifyContent: "center" }}
            >
              <MaterialCommunityIcons name="close" size={20} color="#FFFFFF" />
            </Pressable>
          </View>

          {current ? (
            <View style={{ flex: 1, justifyContent: "center", alignItems: "center", marginVertical: 12 }}>
              <Image source={sourceFor(current)} style={{ width: "100%", height: "100%" }} resizeMode="contain" />
            </View>
          ) : null}

          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 12 }}>
            {images.length > 1 && active !== null ? (
              <Pressable
                disabled={active === 0}
                onPress={() => setActive((i) => (i !== null && i > 0 ? i - 1 : i))}
                style={{ opacity: active === 0 ? 0.35 : 1, paddingHorizontal: 14, paddingVertical: 10, borderRadius: radius.pill, backgroundColor: "rgba(255,255,255,0.14)" }}
              >
                <MaterialCommunityIcons name="chevron-left" size={20} color="#FFFFFF" />
              </Pressable>
            ) : null}

            {current ? (
              <Pressable
                accessibilityRole="button"
                disabled={saving}
                onPress={() => void handleSave(current)}
                style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 20, paddingVertical: 11, borderRadius: radius.pill, backgroundColor: p.primary }}
              >
                {saving ? <ActivityIndicator size={15} color={p.onPrimary} /> : <MaterialCommunityIcons name="download" size={18} color={p.onPrimary} />}
                <Text style={{ color: p.onPrimary, fontFamily: fonts.bodyBold, fontSize: 14 }}>
                  {saving ? "保存中…" : "保存原图"}
                </Text>
              </Pressable>
            ) : null}

            {images.length > 1 && active !== null ? (
              <Pressable
                disabled={active >= images.length - 1}
                onPress={() => setActive((i) => (i !== null && i < images.length - 1 ? i + 1 : i))}
                style={{ opacity: active >= images.length - 1 ? 0.35 : 1, paddingHorizontal: 14, paddingVertical: 10, borderRadius: radius.pill, backgroundColor: "rgba(255,255,255,0.14)" }}
              >
                <MaterialCommunityIcons name="chevron-right" size={20} color="#FFFFFF" />
              </Pressable>
            ) : null}
          </View>
        </View>
      </Modal>
    </>
  );
}

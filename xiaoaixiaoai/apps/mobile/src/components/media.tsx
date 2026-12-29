import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { FlatList, Image, Modal, Pressable, View, type ImageSourcePropType } from "react-native";
import { ActivityIndicator, Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { router } from "expo-router";
import { type GalleryImage, canReadImage, formatBytes, imagePath, imageQuote } from "../../../../packages/protocol/src/artwork-view.ts";
import { XiaoaiNative } from "../../modules/xiaoaixiaoai-native";
import { requireToken } from "../lib/auth";
import { useSettings } from "../lib/store";
import { useAssistant } from "../lib/assistant";
import { selectImage } from "../lib/image-draft";
import { isMockServer } from "../lib/mock";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";
import { ArtworkZoom } from "./ArtworkZoom";

export const GalleryVisible = createContext(true);
type Props = {
  images: GalleryImage[];
  onSaved?: (msg: string) => void;
  onError?: (msg: string) => void;
};

function Picture({ source, name, preview, ready }: {
  source: ImageSourcePropType; name: string; preview?: boolean; ready?: (loaded: boolean) => void;
}) {
  const [retry, reload] = useState(0);
  const [state, set] = useState<"loading" | "failed" | "ready">("loading");
  const p = usePalette();
  const color = preview ? "#fff" : p.skyText;
  const frame = <Image key={retry} source={source} accessibilityLabel={name} resizeMode="contain" resizeMethod="resize"
    style={{ width: "100%", height: "100%" }}
    onLoad={() => { set("ready"); ready?.(true); }}
    onError={() => { set("failed"); ready?.(false); }} />;
  if (state === "failed") return <Pressable accessibilityRole="button" accessibilityLabel="重新加载图片"
    onPress={() => { set("loading"); reload(i => i + 1); }}
    style={{ flex: 1, width: "100%", gap: 8, alignItems: "center", justifyContent: "center" }}>
    <MaterialCommunityIcons name="image-broken-variant" color={color} size={22} />
    <Text style={{ color }}>暂时看不到图片 · 重试</Text>
  </Pressable>;
  return <>
    {frame}
    {state === "loading" && <ActivityIndicator pointerEvents="none" style={{ position: "absolute" }} color={color} />}
  </>;
}

function Preview({ current, source, index, total, saving, save, feedback, choose, close, step }: {
  current: GalleryImage; source: ImageSourcePropType; index: number; total: number;
  saving: boolean; feedback?: string; save?: () => void; choose?: () => void; close: () => void; step: (n: number) => void;
}) {
  const p = usePalette();
  const [loaded, setLoaded] = useState<boolean>();
  const icon = (name: "chevron-left" | "chevron-right" | "close", label: string, onPress: () => void, disabled = false) =>
    <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={disabled} onPress={onPress}
      style={{ opacity: disabled ? .35 : 1, padding: 11, borderRadius: 24, backgroundColor: "rgba(255,255,255,.14)" }}>
      <MaterialCommunityIcons name={name} size={22} color="#fff" />
    </Pressable>;
  const picture = <Picture preview source={source} name={current.name} ready={setLoaded} />;
  return <View style={{ flex: 1, paddingHorizontal: 12, paddingVertical: 36, gap: 14, backgroundColor: "rgba(12,13,26,.96)" }}>
    <View style={{ flexDirection: "row", gap: 10, alignItems: "center" }}>
      <View style={{ flex: 1, gap: 4 }}>
        <Text numberOfLines={1} style={{ color: "#fff", fontFamily: fonts.bodyBold }}>{current.name}</Text>
        <Text style={{ color: "#d8d8ee", fontSize: 12 }}>{index + 1} / {total}{current.bytes && "　" + formatBytes(current.bytes)}</Text>
      </View>
      {icon("close", "关闭预览", close)}
    </View>
    <ArtworkZoom step={step} enabled={!!loaded}>{picture}</ArtworkZoom>
    <Text style={{ textAlign: "center", fontSize: 12, color: "#d8d8ee" }}>
      {feedback ?? ("双击或双指缩放" + (total > 1 ? " · 左右滑动翻页" : ""))}
    </Text>
    <View style={{ flexDirection: "row", justifyContent: "center", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
      {total > 1 && icon("chevron-left", "上一张", () => step(-1), index === 0)}
      {save && <Pressable accessibilityRole="button" disabled={saving || !loaded} onPress={save}
        style={{ padding: 13, borderRadius: 24, opacity: loaded ? 1 : .4, backgroundColor: "rgba(255,255,255,.14)" }}>
        <Text style={{ color: "#fff" }}>{saving ? "保存中…" : "保存原图"}</Text>
      </Pressable>}
      {choose && <Pressable accessibilityRole="button" disabled={!loaded} onPress={choose}
        style={{ padding: 13, borderRadius: 24, opacity: loaded ? 1 : .4, backgroundColor: p.primary }}>
        <Text style={{ color: p.onPrimary, fontFamily: fonts.bodyBold }}>引用这张</Text>
      </Pressable>}
      {total > 1 && icon("chevron-right", "下一张", () => step(1), index === total - 1)}
    </View>
  </View>;
}

/** Changing source, pairing or permission discards the entire preview, including
 * its selected index. A replacement must never inherit a previous tap. */
export function ArtworkGallery(props: Props) {
  const grants = useAssistant(s => s.grants);
  const server = useSettings(s => s.server);
  const device = useSettings(s => s.deviceId);
  if (!props.images.length || !server || props.images.some(i => i.source && !canReadImage(i.source, grants))) return null;
  return <Gallery {...props} key={JSON.stringify([server, device, props.images.map(imagePath)])}
    server={server} device={device} />;
}

function Gallery({ images, server, device, onSaved, onError }: Props & { server: string; device: string | null }) {
  const p = usePalette();
  const visible = useContext(GalleryVisible);
  const [token, setToken] = useState<string>();
  const [active, select] = useState<number>();
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ image: string; text: string }>();
  const demo = isMockServer(server);
  const mounted = visible || active !== undefined;
  useEffect(() => {
    if (!mounted || demo) return;
    let live = true;
    void requireToken(server, device).then(value => live && setToken(value)).catch(() => {
      if (live) setToken("");
    });
    return () => { live = false; };
  }, [mounted, demo, server, device]);
  const step = useCallback((n: number) => {
    select(i => i === undefined ? undefined : Math.min(images.length - 1, Math.max(0, i + n)));
  }, [images.length]);
  const single = images.length === 1;
  const current = active !== undefined ? images[active] : undefined;
  const url = (img: GalleryImage) => server.replace(/\/+$/, "") + imagePath(img);
  function source(img: GalleryImage): ImageSourcePropType {
    if (demo) return img.id === "sample-pet" ? require("../../assets/brand/fleet-snowfluff.png") :
      require("../../assets/brand/aimisi-avatar.png");
    return { uri: url(img), cache: "reload", headers: { Authorization: "Bearer " + token } };
  }
  async function save(img: GalleryImage) {
    if (!token || saving || demo || !img.mime) return;
    setSaving(true);
    setFeedback(undefined);
    try {
      const credential = await requireToken(server, device);
      if (credential !== token || !XiaoaiNative?.saveImage) throw Error();
      await XiaoaiNative.saveImage(url(img), credential, img.name, img.mime);
      const text = "已保存到相册";
      setFeedback({ image: imagePath(img), text });
      onSaved?.(text);
    } catch {
      const text = "图片未保存，请检查电脑连接和相册权限。";
      setFeedback({ image: imagePath(img), text });
      onError?.(text);
    } finally { setSaving(false); }
  }
  const thumb = ({ item: img, index }: { item: GalleryImage; index: number }) => (
    <Pressable accessibilityRole="button" accessibilityLabel={"预览第 " + (index + 1) + " 张 · " + img.name}
      onPress={() => { setFeedback(undefined); select(index); }} disabled={!demo && !token}
      style={{ width: single ? "100%" : 148, backgroundColor: p.surface, borderRadius: radius.md,
        overflow: "hidden", borderWidth: 1, borderColor: p.divider }}>
      <View style={{ height: !img.mime ? 112 : single ? 196 : 127, backgroundColor: p.surface2, alignItems: "center", justifyContent: "center" }}>
        {(demo || token) && visible ? <Picture source={source(img)} name={img.name} /> :
          token === "" ? <Text style={{ color: p.muted }}>请重新连接</Text> : null}
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", padding: 9, gap: 6 }}>
        {!single && <Text style={{ color: p.skyText, fontSize: 12 }}>图 {index + 1}</Text>}
        <Text numberOfLines={1} ellipsizeMode="middle" style={{ color: p.ink, fontSize: 12, flex: 1 }}>{img.name}</Text>
        {single && img.bytes && <Text style={{ color: p.muted, fontSize: 11 }}>{formatBytes(img.bytes)}</Text>}
      </View>
    </Pressable>
  );
  const ref = current && active !== undefined ? imageQuote(current, active) : undefined;
  return <>
    {single ? thumb({ item: images[0]!, index: 0 }) :
      <FlatList horizontal data={images} keyExtractor={imagePath} initialNumToRender={2} windowSize={2}
        showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: space.sm }} renderItem={thumb} />}
    {current && active !== undefined && (demo || token) ? (
      <Modal transparent animationType="fade" onRequestClose={() => select(undefined)}>
        <Preview key={imagePath(current)} current={current} source={source(current)}
          index={active} total={images.length} step={step} close={() => select(undefined)}
          feedback={feedback?.image === imagePath(current) ? feedback.text : undefined}
          saving={saving} save={demo || !current.mime ? undefined : () => void save(current)}
          choose={ref && (() => {
            select(undefined);
            selectImage(ref);
            router.navigate("/");
          })} />
      </Modal>
    ) : null}
  </>;
}

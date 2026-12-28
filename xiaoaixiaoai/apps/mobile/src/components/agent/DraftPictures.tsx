import { useRef, useState } from "react";
import { Image, Pressable, ScrollView, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { PUT_LIMITS } from "@xiaoaixiaoai/protocol";
import { addPictures, canPickImages, pickImages, type Attachment } from "../../lib/attach";
import { usePalette } from "../../theme/theme";
import { radius, space } from "../../theme/tokens";

/** A picker may finish after a picture was removed or sent. Never add it back. */
export function useDraftPictures(setToast: (message: string) => void) {
  const [pictures, setPictures] = useState<Attachment[]>([]);
  const [picking, setPicking] = useState(false);
  const current = useRef<Attachment[]>([]);
  function remove(items: Attachment[]) {
    current.current = current.current.filter(x => !items.includes(x));
    setPictures(current.current);
  }
  async function attach() {
    if (!canPickImages()) return setToast("这个版本的 App 还不能选图片，更新 App 后再试");
    const room = PUT_LIMITS.files - pictures.length;
    if (room <= 0) return setToast(`一次最多发 ${PUT_LIMITS.files} 张图片`);
    setPicking(true);
    try {
      const picked = await pickImages(room);
      if (!picked.length) return;
      const r = addPictures(current.current, picked);
      current.current = r.list;
      setPictures(r.list);
      if (r.note) setToast(r.note);
    } catch (e) {
      setToast(`图片没读出来：${(e as Error).message}`);
    } finally {
      setPicking(false);
    }
  }
  return { pictures, picking, attach, remove };
}

export function DraftPictures({ pictures, remove }: { pictures: Attachment[]; remove: (items: Attachment[]) => void }) {
  const p = usePalette();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", marginTop: space.xs }}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: space.md, paddingLeft: space.lg, paddingRight: space.sm, paddingTop: 8, paddingBottom: 2 }} keyboardShouldPersistTaps="always">
        {pictures.map((x, i) => (
          <View key={x.id} style={{ width: 60, height: 60 }}>
            <Image
              source={{ uri: `data:${x.mime};base64,${x.data}` }}
              accessibilityLabel={`要发送的第 ${i + 1} 张图片`}
              style={{ width: 60, height: 60, borderRadius: radius.sm, backgroundColor: p.surface2, borderWidth: 1, borderColor: p.dark ? p.surface3 : "#FBE3EC" }}
            />
            <Pressable
              onPress={() => remove([x])}
              hitSlop={10}
              accessibilityRole="button"
              accessibilityLabel={`移除第 ${i + 1} 张图片`}
              style={({ pressed }) => ({ position: "absolute", top: -7, right: -7, width: 22, height: 22, borderRadius: 11, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? p.primaryPressed : p.primary, borderWidth: 2, borderColor: p.surface })}
            >
              <MaterialCommunityIcons name="close" size={12} color={p.onPrimary} />
            </Pressable>
          </View>
        ))}
      </ScrollView>
      <Text accessibilityLiveRegion="polite" style={{ color: p.muted, fontSize: 12, paddingRight: space.lg }}>
        {`${pictures.length}/${PUT_LIMITS.files}`}
      </Text>
    </View>
  );
}

import { Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { ImageQuote } from "../../../../../packages/protocol/src/artwork-view.ts";
import { usePalette } from "../../theme/theme";
import { selectImage } from "../../lib/image-draft";

export function ImageReference({ image, ready }: { image: ImageQuote; ready: boolean }) {
  const p = usePalette();
  return (
    <View style={{ marginHorizontal: 16, paddingLeft: 12, borderRadius: 15, backgroundColor: p.accentContainer,
      flexDirection: "row", alignItems: "center", gap: 8 }}>
      <MaterialCommunityIcons name="image-outline" size={20} color={p.accentText} />
      <Text numberOfLines={1} ellipsizeMode="middle" style={{ flex: 1, color: p.ink }}>
        {ready ? "引用第 " + image.number + " 张 · " + image.name : "暂时无法核对图片，请重新选择"}
      </Text>
      <Pressable accessibilityRole="button" accessibilityLabel="移除图片引用" style={{ padding: 14 }}
        onPress={() => selectImage()}>
        <MaterialCommunityIcons name="close" size={18} color={p.muted} />
      </Pressable>
    </View>
  );
}

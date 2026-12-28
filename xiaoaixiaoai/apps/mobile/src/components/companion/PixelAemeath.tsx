import { Image, StyleSheet, View } from "react-native";

// One unaltered still for both surfaces. Source and pixel verification are
// documented in assets/brand/USER-ARTWORK.md.
const original = require("../../../assets/brand/fleet-snowfluff.png");

export function PixelAemeath({ portrait = false }: { portrait?: boolean }) {
  return (
    <View pointerEvents="none" style={portrait ? styles.avatar : styles.full}>
      <Image
        source={original}
        accessible={false}
        fadeDuration={0}
        resizeMode="contain"
        style={portrait ? styles.closeUp : styles.full}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  full: { width: "100%", height: "100%" },
  avatar: { width: "100%", height: "100%", overflow: "hidden", borderRadius: 22 },
  // A 640 × 640 viewport starting at (180, 80) on the 1000 × 1000 source.
  // Only the view clips the portrait. Never recolour or reshape the image.
  closeUp: { position: "absolute", width: "156.25%", height: "156.25%", left: "-28.125%", top: "-12.5%" },
});

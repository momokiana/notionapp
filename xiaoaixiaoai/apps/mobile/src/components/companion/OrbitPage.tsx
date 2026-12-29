import type { ReactNode } from "react";
import { View } from "react-native";
import Svg, { Path } from "react-native-svg";
import { usePalette } from "../../theme/theme";

// The reflections echo the welcome scene. Keep the text area uninterrupted.
export function OrbitPage({ children }: { children: ReactNode }) {
  const p = usePalette();
  return (
    <View style={{ flex: 1, backgroundColor: p.dark ? p.page : "#FFFAF8" }}>
      {children}
    </View>
  );
}

export function Shoreline() {
  const p = usePalette();
  return (
    <View pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants">
      <Svg width="100%" height={12} viewBox="0 0 360 12" preserveAspectRatio="none">
        <Path d="M0 8h360v1H0zM36 4h16v1H36zm8 6h26v1H44zm267-7h30v1h-30zm-28 2h18v1h-18z" fill={p.dark ? p.outline : "#CDC1E3"}/>
        <Path d="M0 5h15v2H0zm20 2h15v2H20zm53-1h30v2H73zm44 3h22v1h-22zm165 1h42v1h-42zM334 6h26v2h-26z" fill={p.sky}/>
        <Path d="M51 7h19v2H51zm162 0h48v2h-48zm54 0h31v2h-31zm55-3h-3V1h-2v3h-3v2h3v3h2V6h3z" fill={p.primary}/>
      </Svg>
    </View>
  );
}

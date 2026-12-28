import { memo } from "react";
import { View } from "react-native";
import Svg, { Path } from "react-native-svg";
import type { PortraitProps } from "../Mascot";
import { usePalette } from "../../theme/theme";
import { PixelAemeath } from "./PixelAemeath";

export type Signal = PortraitProps["phase"] | "waiting" | "quiet" | "news";

// Status lives in the margin, independently of the character's artwork.
// The text beside the portrait distinguishes waiting for a reply from offline.
const marks: Record<Exclude<Signal, "idle">, string> = {
  listening: "M1 4h2v4H1zm4-3h2v10H5zm4 2h2v6H9z",
  speaking: "M5 1h2v1h2v1h2v2H9V4H7v6H6v1H2v-1H1V8h1V7h3z",
  thinking: "M0 9h2v2H0zm4-4h3v3H4zm4-5h4v4H8z",
  waiting: "M0 5h3v3H0zm5 0h3v3H5zm5 0h2v3h-2z",
  quiet: "M4 1h3v1H5v4h1v1h1v1h4v1h-1v1H8v1H4v-1H2V8H1V4h1V2h2z",
  news: "M5 0h3v7H5zm0 9h3v3H5z",
};

export const SnowSignal = memo(function SnowSignal({ phase = "idle", size }: { phase?: Signal; size: number }) {
  const p = usePalette();
  return (
    <View style={{ width: size, height: size }}>
      <PixelAemeath portrait />
      {phase !== "idle" && (
        <Svg width={11} height={11} viewBox="0 0 12 12" accessible={false} style={{ position: "absolute", right: 0, top: 0 }}>
          <Path fill={phase === "news" || phase === "speaking" ? p.accentText : p.skyText} d={marks[phase]} />
        </Svg>
      )}
    </View>
  );
});

import { memo } from "react";
import { Image, View } from "react-native";
import Svg, { Defs, G, LinearGradient, Path, Rect, Stop } from "react-native-svg";
import { PixelAemeath } from "./PixelAemeath";

// The stars are fixed points. The shore and reflection share a 2px grid so
// the drawing stays still when messages arrive or the keyboard opens.
const stars = [
  [12,42],[32,15],[58,31],[72,48],[80,84],[82,13],[103,30],[123,16],
  [137,48],[152,82],[176,24],[21,93],[16,65],[130,117],[49,114],[112,65],
  [27,114],[94,103],[55,57],[299,28],[314,8],[296,90],[12,138],[310,124],
];
const glints = "M-1-6h2v4h1v1h4v2H2v1H1v4h-2V2h-1V1h-4v-2h4v-1h1z";

// The harbour changes light with the phone's local hour. Keep the
// portrait at its source ratio (762 × 1200) including both corner marks.
export const SkyWindow = memo(function SkyWindow({ hour }: { hour: number }) {
  const day = hour >= 5 && hour < 18;
  return (
    <View
      accessible accessibilityRole="image"
      accessibilityLabel="星海上，戴着墨镜的像素小爱弥斯「飞行雪绒」张开机械翼。右边是她抱着小海豹的照片。"
      style={{ width: "100%", maxWidth: 430, aspectRatio: 320 / 232, alignSelf: "center" }}
    >
      <Svg width="100%" height="100%" viewBox="0 0 320 232">
        <Defs>
          <LinearGradient id="night" x1="0%" y1="0%" x2="12%" y2="100%">
            <Stop offset="0%" stopColor={day ? "#2B4787" : "#202049"} />
            <Stop offset="58%" stopColor={day ? "#7474BB" : "#473D84"} />
            <Stop offset="86%" stopColor={day ? "#DA99C8" : "#7664B4"} />
            <Stop offset="100%" stopColor="#FFD3CA" />
          </LinearGradient>
          <LinearGradient id="water" x1="0%" y1="0%" x2="0%" y2="100%">
            <Stop offset="0%" stopColor="#8173BE" />
            <Stop offset="100%" stopColor={day ? "#394B88" : "#282952"} />
          </LinearGradient>
        </Defs>
        <Path d="M10 0h300v4h6v6h4v158H0V10h4V4h6z" fill="url(#night)" />
        <Path d="M0 168h320v54h-4v6h-6v4H10v-4H4v-6H0z" fill="url(#water)" />
        <G transform="translate(0 18)">
        <Path fill="none" stroke="#A59AD8" strokeWidth=".7" d="M94 54Q125 33 143 0M122 51Q144 31 165 0" />
        <Path fill="none" stroke="#F8B6E6" strokeDasharray="2 4" d="M110 52Q137 26 153 0"/>
        <Path d="M14 79l19-13h-4L11 77v2z" fill="#8DCBFF" />
        <Path fill="#FFCCED" d="M0 138h12v-2h12v3h8v2H0zm120 3h8v-2h14v-3h22v6h-44z" />
        <Path fill="#F8CBEA" opacity={0.6} d="M0 90h7v-3h10v3h8v3H0zm138-6h10v-3h12v5h-22z" />
        <Path fill="#575389" d="M0 143h12v-4h7v2h15v5h9v2h95v-3h9v-2h12v-3h11v-4h18v14H0z" />
        <Path fill="#FFCFE2" d="M52 149h74v2H52zm12 5h38v2H64zm6 5h18v2H70zm24 0h6v2h-6zm-24 6h28v2H70zm-9 5h11v2H61zm15 0h10v2H76zm-8 6h12v2H68zm14 4h6v2h-6zm-10 8h12v2H72z" />
        <Path fill="#92CFFF" d="M20 153h22v2H20zm-7 3h6v2h-6zm8 11h12v2H21zm11 14h16v2H32zm13-6h8v2h-8zm83-21h28v2h-28zm-14 9h20v2h-20zm17 6h12v2h-12zm-15 15h35v2h-35zm-4 9h14v1h-14z"/>
        {stars.map(([x,y],i) => <Rect key={i} x={x} y={y} width={i%3 ? 1 : 2} height={i%3 ? 1 : 2} fill={i%2 ? "#FFDFED" : "#96EAFF"} />)}
        {[[12,25],[58,16],[15,98],[151,36],[105,142],[305,66],[150,179],[40,170]].map(([x,y],i) =>
          <Path key={i} d={glints} transform={`translate(${x} ${y}) scale(${i%2 ? 0.58 : 0.9})`} fill={i%3 ? "#FFEBF7" : "#8AF8FF"}/>)}
        </G>
        <Path d="M143 18l10-18h1l-10 18zM165 18l12-18h1l-12 18z" fill="#A59AD8" />
        <Path d="M153 18l10-18" stroke="#F8B6E6" strokeDasharray="2 4" />
        <Path d="M110 211h36v1h-36zm-49 5h33v2H61zm8 5h14v1H69z" fill="#F9D5EC" />
        <G transform="translate(164 6)">
          <Path d="M0 9h4V4h6V0h122v4h6v5h4v202h-4v5h-6v4H10v-4H4v-5H0z" fill="#FFD0E5"/>
          <Path d="M-4 15h2v24h-2zm150 125h2v35h-2z" fill="#8AF8FF"/>
        </G>
      </Svg>
      <View style={{ position: "absolute", left: "1.25%", top: "9.48%", width: "48.75%", aspectRatio: 1 }}>
        <PixelAemeath />
      </View>
      {/* Explicit frame dimensions keep the Android asset's intrinsic
          height from pushing the portrait outside the measured scene. */}
      <Image
        source={require("../../../assets/brand/aimisi-source.jpg")}
        accessible={false} resizeMode="contain"
        style={{ position: "absolute", left: "52.5%", top: "4.52%", width: "41.875%", height: "90.96%" }}
      />
    </View>
  );
});

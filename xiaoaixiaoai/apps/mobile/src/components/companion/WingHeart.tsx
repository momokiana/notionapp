import Svg, { Path } from "react-native-svg";

/** Home tab. A pair of pixel wings carries the heart above the tide. */
export function WingHeart({ color, focused }: { color: string; focused: boolean }) {
  return (
    <Svg width={30} height={22} viewBox="0 0 30 22">
      <Path fill={focused ? "#61BAD8" : color} d="M0 4h6v2h2v3H4v2h3v3H4v-2H2V8H0ZM30 4h-6v2h-2v3h4v2h-3v3h3v-2h2V8h2Z" />
      <Path fill={color} d="M9 5h2V3h3v2h2V3h3v2h2v6h-2v2h-2v2h-1v2h-2v-2h-1v-2h-2v-2H9Z" />
      <Path fill={focused ? "#FFA3C7" : "#FFF6FD"} d="M11 5h2v2h4V5h2v5h-2v2h-1v1h-2v-1h-1v-2h-2Z" />
      <Path fill={color} d="M10 19h4v1h-4Zm6 0h4v1h-4Z" />
    </Svg>
  );
}

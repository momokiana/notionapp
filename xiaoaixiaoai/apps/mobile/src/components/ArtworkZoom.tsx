import { useMemo } from "react";
import { Animated, PanResponder, View, type GestureResponderEvent } from "react-native";

const clamp = (n: number, edge: number) => Math.min(edge, Math.max(-edge, n));
function spread(e: GestureResponderEvent) {
  const [first, second] = e.nativeEvent.touches;
  return first && second ? Math.hypot(first.pageX - second.pageX, first.pageY - second.pageY) : 0;
}

/** Zoom and pan only inside the full-size preview. An unzoomed one-finger
 * swipe changes the selected artifact, never its position in a citation. */
export function ArtworkZoom({ children, step, enabled }: { children: React.ReactNode; step: (direction: number) => void; enabled: boolean }) {
  const control = useMemo(() => gestures(step), [step]);
  return <View style={{ flex: 1, overflow: "hidden" }} {...(enabled && control.responder.panHandlers)}
    onLayout={e => control.layout(e.nativeEvent.layout)}>
    <Animated.View pointerEvents={enabled ? "none" : "auto"} style={{ flex: 1, alignItems: "center", justifyContent: "center",
      transform: [...control.offset.getTranslateTransform(), { scale: control.scale }] }}>
      {children}
    </Animated.View>
  </View>;
}

function gestures(step: (direction: number) => void) {
    let bounds = { width: 0, height: 0 };
    const scale = new Animated.Value(1);
    const offset = new Animated.ValueXY();
    let x = 0, y = 0, zoom = 1, startX = 0, startY = 0, startScale = 1, distance = 0, lastTap = 0;
    function display(z: number, dx: number, dy: number) {
      zoom = Math.min(5, Math.max(1, z));
      x = clamp(dx, (zoom - 1) * bounds.width / 2);
      y = clamp(dy, (zoom - 1) * bounds.height / 2);
      offset.setValue({ x, y });
      scale.setValue(zoom);
    }
    const responder = PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onPanResponderGrant: e => {
        distance = spread(e);
        startX = x;
        startY = y;
        startScale = zoom;
      },
      onPanResponderMove: (e, g) => {
        const span = spread(e);
        if (span && !distance) distance = span;
        if (distance && !span) return;
        if (distance || startScale > 1) display(distance ? startScale * span / distance : startScale,
          startX + g.dx, startY + g.dy);
      },
      onPanResponderRelease: (e, g) => {
        if (distance) return;
        if (Math.hypot(g.dx, g.dy) < 9) {
          const now = Date.now();
          if (now - lastTap < 330) {
            const { locationX, locationY } = e.nativeEvent;
            display(zoom > 1 ? 1 : 2, bounds.width / 2 - locationX, bounds.height / 2 - locationY);
            lastTap = 0;
          } else lastTap = now;
        } else if (zoom === 1 && Math.abs(g.dx) > 48 && Math.abs(g.dx) > Math.abs(g.dy)) {
          step(g.dx < 0 ? 1 : -1);
        }
      },
    });
    return { responder, scale, offset, layout(size: typeof bounds) { bounds = size; } };
}

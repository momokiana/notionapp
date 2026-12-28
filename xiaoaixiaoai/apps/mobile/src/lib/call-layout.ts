/** The call lives inside the chat tab. Size the portrait from the measured
 * middle area, after navigation, controls and any notice have taken space. */
export function callLayout(width: number, middle: number, fontScale: number, captions: boolean) {
  const scale = Math.max(1, Math.min(2, fontScale));
  const gap = Math.max(0, Math.min(40, Math.floor((width - 3 * 84 - 12) / 2)));
  // Keep room for a short question and a two-line answer, including bubbles.
  const reserve = captions ? Math.ceil(74 * scale + 79) : 0;
  const phase = Math.ceil(30 * Math.min(1.4, scale)) + 4;
  const free = middle - phase - reserve - 16;
  const size = Math.floor(Math.min(340, width * (captions ? 0.61 : 0.82), free));
  return { gap, orb: size >= 70 ? size : 0 };
}

export function nearCaptionEnd(offset: number, height: number, content: number) {
  return offset + height >= content - 30;
}

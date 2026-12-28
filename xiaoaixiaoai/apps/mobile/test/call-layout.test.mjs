import assert from "node:assert/strict";
import test from "node:test";
import { callLayout, nearCaptionEnd } from "../src/lib/call-layout.ts";

test("the call leaves room for captions with the tab bar, a notice, and larger type", () => {
  for (const width of [280, 320, 360, 390, 440, 768]) {
    for (const font of [1, 1.3, 1.8]) {
      for (const height of [200, 252, 329, 415, 580]) {
        const { orb, gap } = callLayout(width, height, font, true);
        assert.ok(gap >= 0 && 252 + 2 * gap <= width);
        const remainder = height - Math.ceil(30 * Math.min(1.4, font)) - 20;
        assert.ok(orb >= 0 && orb <= 340);
        assert.ok(remainder - orb >= Math.min(remainder, Math.ceil(74 * font + 79)));
        assert.ok(callLayout(width, height, font, false).orb >= orb);
      }
    }
  }
  assert.ok(callLayout(360, 415, 1, true).orb > 180);
  assert.ok(callLayout(360, 329, 1, true).orb > 110);
});

test("looking back at older captions pauses automatic scrolling until the reader comes back", () => {
  assert.ok(nearCaptionEnd(0, 151, 143));
  assert.ok(!nearCaptionEnd(15, 151, 400));
  assert.ok(nearCaptionEnd(235, 151, 400));
});

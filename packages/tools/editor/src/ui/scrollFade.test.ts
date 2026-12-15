import { expect, test } from "bun:test";

import { scrollEdgesOf } from "./scrollFade";

test("scroll fades appear only at edges where more content lies beyond", () => {
  const vertical = { x: false, y: true };
  // At top of overflowing list: bottom fades, top does not.
  expect(
    scrollEdgesOf(
      {
        scrollTop: 0,
        scrollHeight: 800,
        clientHeight: 200,
        scrollLeft: 0,
        scrollWidth: 200,
        clientWidth: 200,
      },
      vertical,
    ),
  ).toEqual({ top: false, bottom: true, left: false, right: false });

  // In the middle: both top and bottom fade.
  expect(
    scrollEdgesOf(
      {
        scrollTop: 300,
        scrollHeight: 800,
        clientHeight: 200,
        scrollLeft: 0,
        scrollWidth: 200,
        clientWidth: 200,
      },
      vertical,
    ),
  ).toEqual({ top: true, bottom: true, left: false, right: false });

  // At bottom (including subpixel rounding within 1px): top fades, bottom does not.
  expect(
    scrollEdgesOf(
      {
        scrollTop: 599.5,
        scrollHeight: 800,
        clientHeight: 200,
        scrollLeft: 0,
        scrollWidth: 200,
        clientWidth: 200,
      },
      vertical,
    ),
  ).toEqual({ top: true, bottom: false, left: false, right: false });

  // When content fits without overflowing: no edge fades.
  expect(
    scrollEdgesOf(
      {
        scrollTop: 0,
        scrollHeight: 180,
        clientHeight: 200,
        scrollLeft: 0,
        scrollWidth: 180,
        clientWidth: 200,
      },
      { x: true, y: true },
    ),
  ).toEqual({ top: false, bottom: false, left: false, right: false });
});

test("fades follow only axes that can scroll", () => {
  // Horizontal overflow exists in scrollWidth, but horizontal scrolling is disabled (e.g. overflowX: hidden).
  expect(
    scrollEdgesOf(
      {
        scrollTop: 50,
        scrollHeight: 400,
        clientHeight: 200,
        scrollLeft: 0,
        scrollWidth: 500,
        clientWidth: 200,
      },
      { x: false, y: true },
    ),
  ).toEqual({ top: true, bottom: true, left: false, right: false });

  // Both axes scrollable: fades independently on all four edges.
  expect(
    scrollEdgesOf(
      {
        scrollTop: 0,
        scrollHeight: 400,
        clientHeight: 200,
        scrollLeft: 40,
        scrollWidth: 500,
        clientWidth: 200,
      },
      { x: true, y: true },
    ),
  ).toEqual({ top: false, bottom: true, left: true, right: true });
});

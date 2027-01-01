import { expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { buildApp, createApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { Platform } from "@takten/platform";
import { nativePlatform, type NativeHostBindings } from "@takten/platform/native";
import { MeshWriter } from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import { textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";
import {
  Box,
  Drawing,
  Icon,
  Image,
  Scroll,
  setConcealed,
  signal,
  UiApi,
  uiPlugin,
  Vector,
  type HudPath,
  type Ui,
  type UiNode,
} from "@takten/ui";
import { Effect } from "effect";

import {
  BUILTIN_SHADER_BATCH,
  BUILTIN_SHADER_UI_SDF,
  CMD_KIND_CLEAR_SCISSOR,
  CMD_KIND_DRAW_INDEXED,
  CMD_KIND_SCISSOR,
  CMD_KIND_SET_CUSTOM,
  CMD_KIND_SET_GLOBALS,
  CMD_KIND_SET_RENDER_TARGET,
  CMD_STRIDE_WORDS,
  nativeRender,
  nativeUi,
  SDF_VERTEX_STRIDE_FLOATS,
  VERTEX_STRIDE_BYTES,
  VERTEX_STRIDE_WORDS,
  WHITE_TEX_ID,
} from "./index";

interface Frame {
  uniforms: Float32Array;
  targets: number[];
  sizes: number[][];
  released: number[];
  vertices: Float32Array;
  indices: Uint32Array;
  commands: number[][];
}

function withNativeUi(check: (ui: Ui, frame: () => Frame) => void) {
  let submitted: Frame;
  const targets: number[] = [];
  const sizes: number[][] = [];
  const released: number[] = [];
  const unexpected = () => {
    throw new Error("Unexpected native host operation");
  };
  const bindings: NativeHostBindings = {
    init: () => 1,
    windowInfo: (_host, out) => out.set([800, 600, 400, 300, 60]),
    registerShader: () => 0,
    createRenderTarget(_host, id, w, h) {
      targets.push(id);
      sizes.push([w, h]);
      return 0;
    },
    submitFrame(_host, _r, _g, _b, _a, ubo, vertices, indices, words, count) {
      const commands = [];
      for (let i = 0; i < count; i++) {
        const offset = i * CMD_STRIDE_WORDS;
        commands.push(Array.from(words.subarray(offset, offset + CMD_STRIDE_WORDS)));
      }
      submitted = {
        uniforms: new Float32Array(ubo.slice().buffer),
        targets: targets.slice(),
        sizes: sizes.slice(),
        released: released.slice(),
        vertices: new Float32Array(vertices.slice().buffer),
        indices: new Uint32Array(indices.slice().buffer),
        commands,
      };
      return 0;
    },
    free() {},
    lastError: unexpected,
    setTitle: unexpected,
    setFullscreen: unexpected,
    setPresentMode: unexpected,
    pollEvents: unexpected,
    setRelativeMouseMode: unexpected,
    setTextInput: unexpected,
    clipboardGet: unexpected,
    clipboardSet: unexpected,
    uploadTexture: unexpected,
    destroyTexture(_host, id) {
      released.push(id);
    },
    readbackRgba: unexpected,
    audioInit: unexpected,
    audioLoadBytes: unexpected,
    audioUnload: unexpected,
    audioPlay: unexpected,
    audioSetVoice: unexpected,
    audioStopVoice: unexpected,
    audioSeekVoice: unexpected,
    audioVoicePos: unexpected,
    audioSetBusGain: unexpected,
    audioSetBusEffects: unexpected,
    audioSetSuspended: unexpected,
  };
  return runTest(
    Effect.gen(function* () {
      const platform = yield* Platform;
      const app = yield* buildApp(
        createApp()
          .use(assetsPlugin)
          .use(transformPlugin)
          .use(spritePlugin)
          .use(nativeRender())
          .use(textPlugin())
          .use<never, never, UiApi>(uiPlugin({ platform, scale: 2 }))
          .use(nativeUi()),
      );
      check(app.get(UiApi), () => {
        app.frame(1 / 60);
        return submitted;
      });
    }),
    nativePlatform({ bindings }),
  );
}

const overlay = { position: "absolute", top: 0, left: 0, width: 0, height: 0 } as const;

test("opacity overshoot stays bounded at each ancestor during a cascade", () =>
  withNativeUi((ui, frame) => {
    const opacity = signal(1.2);
    ui.mount(() =>
      Box(
        { ...overlay, opacity: 0.5, opacityMode: "cascade" },
        Box({ ...overlay, opacity, opacityMode: "cascade" }, [
          Vector({ ...overlay, d: "M0 0H4V4H0Z", color: 0xffffff }),
          Vector({
            ...overlay,
            shape: { kind: "arc", cx: 8, cy: 5, inner: 1, outer: 3, start: 0, sweep: 1 },
            color: 0xffffff,
          }),
        ]),
      ),
    );
    const first = frame();
    expect(first.vertices[7]).toBe(0.5);
    expect(first.vertices[4 * VERTEX_STRIDE_WORDS + 17]).toBe(0.5);
    expect(first.targets).toEqual([]);
    opacity.set(-0.2);
    expect(frame().indices.length).toBe(0);
  }));

test("switching a retained overlay between mesh and analytic paint drops stale data", () =>
  withNativeUi((ui, frame) => {
    const shape = signal<HudPath>({ kind: "path", d: "M0 0H10V10H0Z" });
    let node!: UiNode;
    ui.mount(() => (node = Vector({ ...overlay, shape, color: 0xffffff })));
    const path = frame();
    expect(path.vertices.byteLength).toBe(4 * VERTEX_STRIDE_BYTES);
    shape.set({ kind: "arc", cx: 12, cy: 10, inner: 0, outer: 6, start: 0, sweep: Math.PI * 2 });
    const arc = frame();
    expect(arc.vertices.length).toBe(4 * SDF_VERTEX_STRIDE_FLOATS);
    expect(arc.commands.find(([kind]) => kind === CMD_KIND_DRAW_INDEXED)).toEqual([
      CMD_KIND_DRAW_INDEXED,
      BUILTIN_SHADER_UI_SDF,
      WHITE_TEX_ID,
      0,
      6,
      0,
    ]);
    setConcealed(node, true);
    expect(frame().indices.length).toBe(0);
    shape.set({ kind: "path", d: "M0 0H8V8Z" });
    setConcealed(node, false);
    const restored = frame();
    const mesh = node.vector!.chunks[0]!;
    expect(restored.vertices.byteLength).toBe((mesh.positions.length / 2) * VERTEX_STRIDE_BYTES);
    expect(restored.indices).toEqual(new Uint32Array(mesh.indices));
    for (let i = 0; i < mesh.positions.length / 2; i++) {
      expect(restored.vertices[VERTEX_STRIDE_WORDS * i]).toBe(2 * mesh.positions[i * 2]!);
      expect(restored.vertices[VERTEX_STRIDE_WORDS * i + 1]).toBe(2 * mesh.positions[i * 2 + 1]!);
    }
    expect(restored.targets).toEqual([]);
  }));

test("scroll edge fades apply to upright vector windows and rotated windows keep a hard mask", () =>
  withNativeUi((ui, frame) => {
    const angle = signal(0);
    ui.mount(() =>
      Scroll(
        {
          ...overlay,
          left: 24,
          top: 25,
          width: 42,
          height: 20,
          rotate: angle,
          edgeFade: 5,
          scrollbar: false,
        },
        Box({ height: 50, shrink: 0 }, Vector({ ...overlay, d: "M0 0H42V50H0Z", color: 0x11ccff })),
      ),
    );
    const fade = (submitted: Frame) => {
      const cmd = submitted.commands.find(([kind]) => kind === CMD_KIND_SET_CUSTOM)!;
      const start = cmd[1]! / 4 + 36 + 16;
      return Array.from(submitted.uniforms.subarray(start, start + 4));
    };
    expect(fade(frame())).toEqual([0, 0, 5, 0]);
    angle.set(0.5);
    expect(fade(frame())).toEqual([0, 0, 0, 0]);
  }));

test("a fading overlay composites overlapping ink once and preserves geometry outside the layout box", () =>
  withNativeUi((ui, frame) => {
    const opacity = signal(0.5);
    ui.mount(() =>
      Box({ ...overlay, top: 20, left: 30, opacity }, [
        Vector({ ...overlay, d: "M-10 -5H5V10H-10Z", color: 0xff4400 }),
        Vector({ ...overlay, d: "M0 0H9V6H0Z", color: 0x11ccff }),
      ]),
    );
    const first = frame();
    expect(first.targets.length).toBe(1);
    const draws = first.commands.filter(([kind]) => kind === CMD_KIND_DRAW_INDEXED);
    expect(draws.map((c) => c[2])).toEqual([WHITE_TEX_ID, first.targets[0]]);
    expect(first.vertices[7]).toBe(1);
    const quad = 8 * VERTEX_STRIDE_WORDS;
    expect(first.vertices[quad + 7]).toBe(0.5);
    expect(first.vertices[quad]).toBeLessThanOrEqual(40);
    expect(first.vertices[quad + 1]).toBeLessThanOrEqual(30);
    expect(first.vertices[quad + 2 * VERTEX_STRIDE_WORDS]).toBeGreaterThanOrEqual(78);
    expect(first.vertices[quad + 2 * VERTEX_STRIDE_WORDS + 1]).toBeGreaterThanOrEqual(60);
    ui.resetDiagnostics();
    opacity.set(0.25);
    const faded = frame();
    expect(faded.targets).toEqual(first.targets);
    expect(faded.vertices[quad + 7]).toBe(0.25);
    opacity.set(1);
    expect(frame().released).toEqual(first.targets);
    expect(ui.diagnostics.vectorRebuilds).toBe(0);
  }));

test("offscreen masks are bounded by the viewport, even for an oversized scrolling region", () =>
  withNativeUi((ui, frame) => {
    const left = signal(190);
    ui.mount(() =>
      Box(
        { ...overlay, top: 145, left, width: 6000, height: 8000, radius: 5, overflow: "hidden" },
        Vector({ ...overlay, d: "M0 0H9V6H0Z", color: 0x11ccff }),
      ),
    );
    const first = frame();
    expect(first.sizes).toEqual([[40, 20]]);
    left.set(225);
    const clipped = frame();
    expect(clipped.indices.length).toBe(0);
    expect(clipped.released).toEqual(first.targets);
  }));

test("nested corner and diamond masks follow the clip transform, coexist with scissor and release their targets", () =>
  withNativeUi((ui, frame) => {
    const hidden = signal(false);
    const box = { ...overlay, width: 40, height: 40, overflow: "hidden" } as const;
    ui.mount(() => [
      Box(
        { ...box, top: 20, left: 10, opacity: () => (hidden() ? 0 : 1) },
        Box(
          { ...box, radiusTopLeft: 8, radiusBottomRight: 14 },
          Box({ ...box, rotate: Math.PI / 4 }, [
            Vector({ ...overlay, d: "M-20 -20H60V60H-20Z", color: 0xff1100 }),
            Vector({
              ...overlay,
              color: 0xffffff,
              shape: {
                kind: "arc",
                cx: 20,
                cy: 20,
                inner: 12,
                outer: 24,
                start: 0,
                sweep: Math.PI,
              },
            }),
          ]),
        ),
      ),
      Vector({ ...overlay, d: "M0 0H5V5H0Z", color: 0xff0044 }),
    ]);
    const first = frame();
    expect(first.targets.length).toBe(2);
    const [outer, inner] = first.targets;
    expect(
      first.commands.filter(([kind]) => kind === CMD_KIND_SET_RENDER_TARGET).map((c) => c[1]),
    ).toEqual([outer, inner, outer, 0]);
    const masks = first.commands
      .filter(([kind]) => kind === CMD_KIND_SET_CUSTOM)
      .map((cmd) => {
        const start = cmd[1]! / 4 + 36;
        return first.uniforms.subarray(start, start + 16);
      });
    // The nested target starts at the intersection with the outer 80 x 80 logical window.
    const diamond = masks[0]!;
    expect(diamond[0]).toBeCloseTo(Math.SQRT1_2 / 2);
    expect(diamond[1]).toBeCloseTo(Math.SQRT1_2 / 2);
    expect(diamond[2]).toBeCloseTo(20 - Math.SQRT2 * 20);
    expect(diamond[4]).toBeCloseTo(-Math.SQRT1_2 / 2);
    expect(diamond[6]).toBeCloseTo(20);
    expect(Array.from(masks[1]!.slice(8, 12))).toEqual([8, 0, 14, 0]);
    const draws = first.commands.filter(([kind]) => kind === CMD_KIND_DRAW_INDEXED);
    expect(draws.map((c) => c[2])).toEqual([0, 0, inner, outer, 0]);
    expect(draws.at(-1)![1]).toBe(BUILTIN_SHADER_BATCH);
    expect(frame().targets).toEqual(first.targets);
    hidden.set(true);
    const visible = frame();
    expect(visible.indices.length).toBe(6);
    expect(visible.released).toEqual(first.targets);
  }));

test("mapped clips intersect at device resolution, restore for siblings, and suppress hidden ink", () =>
  withNativeUi((ui, frame) => {
    const reveal = signal(0.5);
    const path = () => Vector({ ...overlay, d: "M-30 -30H50V60H-30Z", color: 0x123456 });
    ui.mount(() => [
      Box({ ...overlay, display: "none" }, path()),
      Box({ ...overlay, opacity: 0 }, path()),
      Box({ ...overlay, scaleY: 0 }, path()),
      Box({ ...overlay, overflow: "hidden" }, path()),
      Box({ ...overlay, top: 10, left: -5, width: 30, height: 20, overflow: "hidden" }, [
        Box(
          { ...overlay, left: 15, top: 5, width: 20, height: 25, reveal, revealFrom: "right" },
          path(),
        ),
        path(),
      ]),
      path(),
    ]);
    const visible = frame();
    expect(visible.commands.filter(([kind]) => kind !== CMD_KIND_SET_GLOBALS)).toEqual([
      [CMD_KIND_SCISSOR, 0, 40, 100, 80, 0],
      [CMD_KIND_SCISSOR, 80, 60, 20, 60, 0],
      [CMD_KIND_DRAW_INDEXED, 1, 0, 0, 6, 0],
      [CMD_KIND_SCISSOR, 0, 40, 100, 80, 0],
      [CMD_KIND_DRAW_INDEXED, 1, 0, 6, 6, 0],
      [CMD_KIND_CLEAR_SCISSOR, 0, 0, 0, 0, 0],
      [CMD_KIND_DRAW_INDEXED, 1, 0, 12, 6, 0],
    ]);
    reveal.set(0);
    expect(frame().indices.length).toBe(12);
  }));

test("hover and disabled washes tint batched icons and meshes and leave missing images empty", () =>
  withNativeUi((ui, frame) => {
    const disabled = signal(false);
    const mesh = new MeshWriter();
    mesh.rect(0, 0, 24, 24, 0, 0, 1, 1);
    ui.mount(() =>
      Box(
        {
          ...overlay,
          width: 96,
          height: 96,
          disabled,
          transition: "none",
          hoverStyle: { wash: "#ff000080" },
          disabledStyle: { wash: "#00ff00" },
          onPress() {},
        },
        [
          Icon({ name: "minus", size: 24, color: 0x0000ff }),
          Image({ src: 0, width: 24, height: 24 }),
          Drawing({ width: 24, height: 24, draw: () => mesh.build() }),
          Icon({ name: "minus", size: 24, wash: "#ffffff" }),
        ],
      ),
    );
    const normal = frame();
    expect(normal.indices).toHaveLength(18);
    const firstColor = (f: Frame) => Array.from(f.vertices.subarray(4, 8));
    // The middle quad carries straight RGBA in the host's fourth tag, one per vertex.
    const meshWash = (f: Frame) => {
      const words = new Uint32Array(f.vertices.buffer);
      return [4, 5, 6, 7].map((vertex) => words[vertex * VERTEX_STRIDE_WORDS + 11]);
    };
    expect(meshWash(normal)).toEqual([0, 0, 0, 0]);
    expect(firstColor(normal)).toEqual([0, 0, 1, 1]);
    ui.pointer.handle({
      type: "pointermove",
      id: 1,
      pointerType: "mouse",
      x: 20,
      y: 20,
      buttons: 0,
    });
    const hovered = frame();
    expect(hovered.indices).toEqual(normal.indices);
    expect(hovered.commands).toEqual(normal.commands);
    expect(firstColor(hovered)).toEqual([Math.fround(128 / 255), 0, Math.fround(127 / 255), 1]);
    expect(meshWash(hovered)).toEqual(Array.from({ length: 4 }, () => 0xff000080));
    const ownWash = 8 * VERTEX_STRIDE_WORDS;
    expect(hovered.vertices.subarray(ownWash)).toEqual(normal.vertices.subarray(ownWash));
    ui.pointer.handle({
      type: "pointermove",
      id: 1,
      pointerType: "mouse",
      x: 200,
      y: 200,
      buttons: 0,
    });
    expect(frame().vertices).toEqual(normal.vertices);
    disabled.set(true);
    const dimmed = frame();
    expect(dimmed.indices).toEqual(normal.indices);
    expect(dimmed.commands).toEqual(normal.commands);
    expect(firstColor(dimmed)).toEqual([0, 1, 0, 1]);
    expect(meshWash(dimmed)).toEqual(Array.from({ length: 4 }, () => 0x00ff00ff));
    expect(dimmed.vertices.subarray(ownWash)).toEqual(normal.vertices.subarray(ownWash));
  }));

test("a painted ancestor tints ink outside its box and respects a vector's own wash", () =>
  withNativeUi((ui, frame) => {
    ui.mount(() =>
      Box({ ...overlay, width: 8, height: 8, background: "#0000ff80", wash: "#ff000080" }, [
        Vector({ ...overlay, d: "M10 0H14V4H10Z", color: 0x0000ff }),
        Vector({ ...overlay, d: "M1 1H5V5H1Z", color: 0x00ffff, wash: "#00ff00" }),
      ]),
    );
    const { vertices, indices } = frame();
    const r = Math.fround(128 / 255);
    const b = Math.fround(127 / 255);
    expect(Array.from(vertices.slice(4, 8))).toEqual([r, 0, b, 1]);
    expect(
      Array.from(vertices.slice(4 * VERTEX_STRIDE_WORDS + 4, 4 * VERTEX_STRIDE_WORDS + 8)),
    ).toEqual([0, 1, 0, 1]);
    const box = 8 * VERTEX_STRIDE_WORDS;
    expect(Array.from(vertices.slice(box + 14, box + 18))).toEqual([r, 0, b, r]);
    expect(indices.length).toBe(18);
  }));

test("wash tints only vector ink and preserves its coverage across empty parent boxes", () =>
  withNativeUi((ui, frame) => {
    ui.mount(() =>
      Box({ ...overlay, width: 24, height: 24, wash: "#ff000080" }, [
        Vector({ ...overlay, d: "M0 0H4V4H0Z", color: 0x800000ff }),
        Vector({ ...overlay, d: "M5 5H9V9H5Z", color: 0x00ffff, wash: "#00ff00" }),
      ]),
    );
    const { vertices, indices } = frame();
    expect(indices.length).toBe(12);
    const red = Math.fround(128 / 255);
    expect(Array.from(vertices.slice(4, 8))).toEqual([red, 0, Math.fround(127 / 255), red]);
    expect(
      Array.from(vertices.slice(4 * VERTEX_STRIDE_WORDS + 4, 4 * VERTEX_STRIDE_WORDS + 8)),
    ).toEqual([0, 1, 0, 1]);
  }));

test("zero-size paths and polylines retain every chunk, transform and authored color in paint order", () =>
  withNativeUi((ui, frame) => {
    const color = signal(0x80ff6600);
    ui.mount(() =>
      Box(
        { ...overlay, left: 30, top: 20, opacity: 0.5, opacityMode: "cascade", color: "#0000ff" },
        [
          Vector({
            ...overlay,
            color: 0x22ccff,
            shape: { kind: "polyline", xy: new Float32Array([0, 0, 6, 0]), closed: false },
            strokeWidth: 2,
            scaleX: 3,
          }),
          Vector({
            ...overlay,
            zIndex: -1,
            color,
            opacity: 0.5,
            d: "M -4 -1 H 0 V 1 H -4 Z M 1 -1 H 4 V 1 H 1 Z",
            chunkBudget: { maxChunkVertices: 4 },
            rotate: Math.PI / 2,
          }),
        ],
      ),
    );
    const { commands, vertices, indices } = frame();
    expect(commands.filter(([kind]) => kind === CMD_KIND_DRAW_INDEXED)).toEqual([
      [CMD_KIND_DRAW_INDEXED, BUILTIN_SHADER_BATCH, WHITE_TEX_ID, 0, 18, 0],
    ]);
    expect(new Set(indices)).toEqual(new Set(Array.from({ length: 12 }, (_, i) => i)));
    const vertex = (i: number) =>
      vertices.subarray(i * VERTEX_STRIDE_WORDS, (i + 1) * VERTEX_STRIDE_WORDS);
    const points = (start: number, count: number) =>
      Array.from({ length: count }, (_, i) => Array.from(vertex(start + i).slice(0, 2)));
    expect(points(0, 8)).toContainEqual([62, 32]);
    expect(points(0, 8)).toContainEqual([58, 48]);
    expect(points(8, 4)).toContainEqual([96, 42]);
    expect(Array.from(vertex(0).slice(4, 8))).toEqual([
      1,
      Math.fround(0.4),
      0,
      Math.fround(32 / 255),
    ]);
    expect(vertex(9)[7]).toBe(0.5);
    ui.resetDiagnostics();
    color.set(0x00ffff);
    const updated = frame();
    expect(Array.from(updated.vertices.slice(4, 8))).toEqual([0, 1, 1, 0.25]);
    expect(ui.diagnostics.vectorRebuilds).toBe(0);
  }));

test("analytic sectors and dashed strokes update in one batch between path draws", () =>
  withNativeUi((ui, frame) => {
    const sweep = signal(-Math.PI / 2);
    const phase = signal(-3);
    const stroke = signal(4);
    const opacity = signal(0.75);
    const anchor = { cx: 17, cy: 21, start: Math.PI, inner: 0, outer: 10 };
    const path = () => Vector({ ...overlay, d: "M0 0H2V2H0Z", color: 0xffffff });
    ui.mount(() =>
      Box({ ...overlay, left: 15, top: 8, opacity: 0.5, opacityMode: "cascade" }, [
        path(),
        Vector({
          ...overlay,
          shape: { ...anchor, kind: "sector", sweep: Math.PI },
          color: 0xff7741,
        }),
        Vector({
          ...overlay,
          shape: { ...anchor, kind: "arc", inner: 8, sweep },
          color: 0x8000ffff,
          strokeWidth: stroke,
          dash: [5, 3],
          dashOffset: phase,
          opacity,
        }),
        path(),
      ]),
    );
    const first = frame();
    const sdfBase = 8 * VERTEX_STRIDE_BYTES;
    expect(first.commands.filter(([kind]) => kind === CMD_KIND_DRAW_INDEXED)).toEqual([
      [0, BUILTIN_SHADER_BATCH, WHITE_TEX_ID, 0, 6, 0],
      [0, BUILTIN_SHADER_UI_SDF, WHITE_TEX_ID, 6, 12, sdfBase],
      [0, BUILTIN_SHADER_BATCH, WHITE_TEX_ID, 18, 6, 0],
    ]);
    const vertex = (f: Frame, i: number) => {
      const start = sdfBase / 4 + i * SDF_VERTEX_STRIDE_FLOATS;
      return f.vertices.subarray(start, start + SDF_VERTEX_STRIDE_FLOATS);
    };
    const sun = vertex(first, 0);
    expect((sun[0]! + vertex(first, 2)[0]!) / 2).toBe(64);
    expect((sun[1]! + vertex(first, 2)[1]!) / 2).toBe(58);
    expect(Array.from(sun.slice(6, 10))).toEqual([
      0,
      10,
      Math.fround(Math.PI),
      Math.fround(Math.PI),
    ]);
    expect(sun[17]).toBe(0.5);
    const ring = vertex(first, 4);
    expect(Array.from(ring.slice(6, 13))).toEqual([
      7,
      11,
      Math.fround(Math.PI),
      Math.fround(-Math.PI / 2),
      5,
      3,
      -3,
    ]);
    expect(ring[17]).toBeCloseTo(48 / 255);
    ui.resetDiagnostics();
    sweep.set(Math.PI * 2);
    phase.set(8.75);
    stroke.set(20);
    opacity.set(0.25);
    const next = vertex(frame(), 4);
    expect(Array.from(next.slice(6, 13))).toEqual([
      0,
      19,
      Math.fround(Math.PI),
      Math.fround(Math.PI * 2),
      5,
      3,
      8.75,
    ]);
    expect(next[17]).toBeCloseTo(16 / 255);
    sweep.set(0);
    expect(frame().indices.length).toBe(18);
    expect(ui.diagnostics.vectorRebuilds).toBe(0);
    expect(ui.diagnostics.layouts).toBe(0);
  }));

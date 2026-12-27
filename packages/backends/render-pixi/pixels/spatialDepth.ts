import { Camera2D, Camera3D } from "@takten/camera";
import { Primitive3D, Surface3D } from "@takten/graphics3d";
import { addTransform3D, Transform3D } from "@takten/transform";
import { type DepthTexture, Vector3, WebGPUCoordinateSystem } from "three";
import { webGLReversedDepth } from "../src/gpuCaps";
import type { PixiRender } from "../src/index";
import { check, shots } from "./report";
import { BACKEND, makeApp } from "./scene";

export async function spatialDepth() {
  await panels(false);
  await panels(true);
}

async function panels(antialias: boolean) {
  const s = await makeApp(96, 64, { graphics3D: true, antialias });
  const { world, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    addTransform3D(world, camera);
    world.add(camera, Camera3D, { near: 0.1, far: 2000, height: 2000 });
    function panel(color: number) {
      const id = world.spawn();
      addTransform3D(world, id, { scaleX: 1200, scaleY: 1200 });
      world.add(id, Primitive3D, { kind: "plane" });
      world.add(id, Surface3D, { kind: "basic", color });
      return id;
    }
    const green = panel(0x00ff00);
    const red = panel(0xff0000);
    const gl = BACKEND === "webgl2" ? s.canvas.getContext("webgl2") : null;
    const supported = !gl || webGLReversedDepth(gl, antialias);
    let projection: number[] = [];
    let attachment: (number | string)[] = [];
    (render as PixiRender).setSpatialOverlay((scene, eye) => {
      const z = (distance: number) =>
        new Vector3(0, 0, -distance).applyMatrix4(eye.projectionMatrix).z;
      projection = [
        z(eye.near),
        z(eye.far),
        Number(eye.reversedDepth),
        Number(eye.coordinateSystem === WebGPUCoordinateSystem),
      ];
      const after = scene.onAfterRender;
      scene.onAfterRender = (renderer) => {
        if (gl) {
          const control = gl.getExtension("EXT_clip_control");
          const depth = (field: number) =>
            gl.getFramebufferAttachmentParameter(gl.DRAW_FRAMEBUFFER, gl.DEPTH_ATTACHMENT, field);
          attachment = [
            depth(gl.FRAMEBUFFER_ATTACHMENT_DEPTH_SIZE),
            depth(gl.FRAMEBUFFER_ATTACHMENT_COMPONENT_TYPE),
            gl.getParameter(gl.SAMPLES),
            gl.getParameter(gl.DEPTH_CLEAR_VALUE),
            gl.getParameter(gl.DEPTH_FUNC),
            Number(
              !!control && gl.getParameter(control.CLIP_DEPTH_MODE_EXT) === control.ZERO_TO_ONE_EXT,
            ),
          ];
        } else {
          // r188 types Scene.onAfterRender as WebGL even on WebGPU.
          const gpu = renderer as unknown as {
            backend: { get(depth: DepthTexture): { texture: GPUTexture } };
            getClearDepth(): number;
          };
          const target = renderer.getRenderTarget()!;
          const { texture } = gpu.backend.get(target.depthTexture!);
          attachment = [texture.format, texture.sampleCount, gpu.getClearDepth()];
        }
      };
      return () => {
        scene.onAfterRender = after;
      };
    });

    async function compare(label: string, reversed = supported) {
      const mode = (reversed ? "reversed" : "standard") + (antialias ? "-4x" : "-1x");
      const frame = label + " " + mode + " " + render.quality;
      // Swap depth without changing material / entity order.
      for (const front of [green, red]) {
        const gap = reversed ? 0.01 : 8;
        world.setField(green, Transform3D, "z", front === green ? -1500 : -1500 - gap);
        world.setField(red, Transform3D, "z", front === red ? -1500 : -1500 - gap);
        projection = [];
        attachment = [];
        s.frame();
        const view = render.views[0]!;
        if (view.kind !== "3d" || render.spatial.kind !== "rendered")
          throw Error("expected a spatial view");
        const expected = [reversed ? 1 : -1, reversed ? 0 : 1, Number(reversed), Number(!gl)];
        check(
          frame + " prepares projection before drawing",
          expected.every((v, i) => Math.abs(v - projection[i]!) < 1e-6),
          { projection, expected },
        );
        const state = gl
          ? [
              reversed ? 32 : 24,
              reversed ? gl.FLOAT : gl.UNSIGNED_NORMALIZED,
              antialias ? 4 : 0,
              Number(!reversed),
              reversed ? gl.GEQUAL : gl.LEQUAL,
              Number(reversed),
            ]
          : ["depth32float", antialias ? 4 : 1, 0];
        check(
          frame + " uses the matching depth attachment and device state",
          state.every((v, i) => v === attachment[i]),
          { attachment, state },
        );
        const pixels = await s.pixels();
        const sample = pixels.at(48, 32);
        const pick = await render.spatial.pick(view, 48, 32);
        check(
          frame + " shows and picks the near panel at 1500 m, gap " + gap + " m",
          sample[front === red ? 0 : 1]! > 200 &&
            sample[front === red ? 1 : 0]! < 10 &&
            pick.kind === "hit" &&
            pick.entity === front,
          { sample, pick: pick.kind === "hit" ? pick.entity : pick.kind, front },
        );
        if (front === green) shots["depth-" + label + "-" + mode] = pixels.png;
        if (gl) {
          const depth = gl.getParameter(gl.DEPTH_CLEAR_VALUE);
          const active = gl.getExtension("EXT_clip_control");
          const range = active && gl.getParameter(active.CLIP_DEPTH_MODE_EXT);
          const error = gl.getError();
          check(
            frame + " returns default depth state to Pixi",
            depth === 1 &&
              (!active || range === active.NEGATIVE_ONE_TO_ONE_EXT) &&
              error === gl.NO_ERROR,
            { depth, range, error },
          );
        }
      }
    }
    render.setQuality("low");
    await compare("first");
    render.setQuality("high");
    world.setField(camera, Camera3D, "projection", "orthographic");
    await compare("ortho");
    world.setField(camera, Camera3D, "projection", "perspective");
    await s.loseGpu();
    await compare("restored");
    if (gl && supported) {
      const { getExtension, checkFramebufferStatus } = gl;
      try {
        if (antialias) {
          const get = gl.getExtension.bind(gl);
          gl.getExtension = ((name: string) =>
            name === "EXT_clip_control" ? null : get(name)) as typeof getExtension;
          await s.loseGpu();
          await compare("without-clip", false);
          gl.getExtension = getExtension;
        }
        // A single-sample depth texture can work even when a 4x buffer fails.
        gl.checkFramebufferStatus = (target) => {
          if (
            target === gl.DRAW_FRAMEBUFFER &&
            gl.getFramebufferAttachmentParameter(
              target,
              gl.DEPTH_ATTACHMENT,
              gl.FRAMEBUFFER_ATTACHMENT_COMPONENT_TYPE,
            ) === gl.FLOAT &&
            gl.getFramebufferAttachmentParameter(
              target,
              gl.DEPTH_ATTACHMENT,
              gl.FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE,
            ) === (antialias ? gl.RENDERBUFFER : gl.TEXTURE)
          )
            return gl.FRAMEBUFFER_UNSUPPORTED;
          return checkFramebufferStatus.call(gl, target);
        };
        await s.loseGpu();
        await compare(antialias ? "without-d32f-msaa" : "without-d32f", false);
      } finally {
        Object.assign(gl, { getExtension, checkFramebufferStatus });
      }
      await s.loseGpu();
      await compare("requalified");
    }
  } finally {
    s.dispose();
  }
}

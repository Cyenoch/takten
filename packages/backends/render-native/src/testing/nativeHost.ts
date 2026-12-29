import type { NativeHostBindings } from "@takten/platform/native";
import { CMD_STRIDE_WORDS } from "../batch";

export function makeFakeRenderBindings() {
  const shaders: { id: number; wgsl: string; flags: number }[] = [];
  const textures = new Map<number, { w: number; h: number; linear: boolean; isRt?: boolean }>();
  const renderTargetCreates: { texId: number; w: number; h: number }[] = [];
  const submits: {
    clear: [number, number, number, number];
    uboBytes: number;
    uboF32: Float32Array;
    vtxBytes: number;
    vtxF32: Float32Array;
    idxBytes: number;
    cmds: Uint32Array;
    cmdCount: number;
    canvas: [number, number];
  }[] = [];

  const bindings: NativeHostBindings = {
    init: () => 1,
    lastError: () => 0,
    windowInfo() {},
    setTitle() {},
    setFullscreen() {},
    setPresentMode() {},
    pollEvents: () => 0,
    setRelativeMouseMode: () => true,
    setTextInput() {},
    clipboardGet: () => 0,
    clipboardSet() {},
    prepareSpatialPost: () => 0,
    registerShader(_host, id, wgslBytes, flags) {
      shaders.push({ id, wgsl: new TextDecoder().decode(wgslBytes), flags });
      return 0;
    },
    uploadTexture(_host, texId, _rgba, width, height, linear) {
      textures.set(texId, { w: width, h: height, linear, isRt: false });
      return 0;
    },
    createRenderTarget(_host, texId, width, height) {
      renderTargetCreates.push({ texId, w: width, h: height });
      textures.set(texId, { w: width, h: height, linear: true, isRt: true });
      return 0;
    },
    destroyTexture(_host, texId) {
      textures.delete(texId);
    },
    submitFrame(
      _host,
      clearR,
      clearG,
      clearB,
      clearA,
      ubo,
      vtx,
      idx,
      cmds,
      cmdCount,
      canvasWidth,
      canvasHeight,
    ) {
      const uboCopy = ubo.slice();
      const vtxCopy = vtx.slice();
      submits.push({
        clear: [clearR, clearG, clearB, clearA],
        uboBytes: ubo.byteLength,
        uboF32: new Float32Array(uboCopy.buffer, uboCopy.byteOffset, uboCopy.byteLength / 4),
        vtxBytes: vtx.byteLength,
        vtxF32: new Float32Array(vtxCopy.buffer, vtxCopy.byteOffset, vtxCopy.byteLength / 4),
        idxBytes: idx.byteLength,
        cmds: cmds.slice(0, cmdCount * CMD_STRIDE_WORDS),
        cmdCount,
        canvas: [canvasWidth, canvasHeight],
      });
      return 0;
    },
    readbackRgba(_host, outBuf, outWH) {
      outWH[0] = 2;
      outWH[1] = 2;
      outBuf.fill(255, 0, 16);
      return 0;
    },
    free() {},
    audioInit: () => 0,
    audioLoadBytes: () => 0,
    audioUnload() {},
    audioPlay: () => 0,
    audioSetVoice() {},
    audioStopVoice() {},
    audioSeekVoice() {},
    audioVoicePos: () => 0,
    audioSetBusGain() {},
    audioSetBusEffects: () => 0,
    audioSetSuspended() {},
  };

  return { bindings, shaders, textures, renderTargetCreates, submits };
}

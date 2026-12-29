import { expect, test } from "bun:test";
import { Geometry, GlProgram, Shader, State, Texture, type WebGLRenderer } from "pixi.js";

import { createWebGL2Warmup, type Drawable } from "./device";
import { withHeadlessDomAdapter } from "./renderTestHarness";

function makeDrawable(): Drawable {
  const glProgram = GlProgram.from({
    name: `warmup-test-${Math.random()}`,
    vertex: `#version 300 es
in vec2 aPosition;
void main() { gl_Position = vec4(aPosition, 0.0, 1.0); }`,
    fragment: `#version 300 es
precision highp float;
out vec4 finalColor;
void main() { finalColor = vec4(1.0); }`,
  });
  const shader = new Shader({ glProgram, resources: {} });
  const geometry = new Geometry({
    attributes: {
      aPosition: { buffer: new Float32Array([0, 0, 1, 0, 0, 1]), format: "float32x2" },
    },
  });
  return { geometry, shader, state: State.for2d(), target: Texture.WHITE };
}

function createMockWebGL2(options: { parallelPolls?: number; headlessNoFbo?: boolean }) {
  const COMPLETION_STATUS_KHR = 0x91b1;
  const LINK_STATUS = 0x8b82;
  const VERTEX_SHADER = 0x8b31;
  const FRAGMENT_SHADER = 0x8b30;
  const FRAMEBUFFER = 0x8d40;
  const RENDERBUFFER = 0x8d41;
  const FRAMEBUFFER_COMPLETE = 0x8cd5;
  const FRAMEBUFFER_BINDING = 0x8ca6;
  const VIEWPORT = 0x0ba2;
  const SCISSOR_BOX = 0x0c10;
  const SCISSOR_TEST = 0x0c11;
  const BLEND = 0x0be2;
  const CURRENT_PROGRAM = 0x8b8d;
  const VERTEX_ARRAY_BINDING = 0x85b5;
  const ARRAY_BUFFER_BINDING = 0x8894;
  const ARRAY_BUFFER = 0x8892;
  const TRIANGLES = 0x0004;
  const DEPTH_TEST = 0x0b71;
  const STENCIL_TEST = 0x0b90;
  const DEPTH_WRITEMASK = 0x0b72;
  const COLOR_WRITEMASK = 0x0c23;
  const UNIFORM_BUFFER = 0x8a11;
  const UNIFORM_BUFFER_BINDING = 0x8a28;
  const UNIFORM_BUFFER_START = 0x8a29;
  const UNIFORM_BUFFER_SIZE = 0x8a2a;

  const initialFbo = { id: "initial-fbo" };
  const initialProgram = { id: "initial-prog" };
  const initialVao = { id: "initial-vao" };
  const initialArrayBuf = { id: "initial-vbo" };
  const initialUniformBuf = { id: "initial-ubo" };
  const initialIndexedUbo2 = { id: "slot2-ubo" };

  const state = {
    fbo: initialFbo as unknown,
    viewport: new Int32Array([10, 20, 800, 600]),
    scissor: new Int32Array([10, 20, 400, 300]),
    scissorTest: true,
    blend: true,
    depthTest: false,
    depthMask: false,
    stencilTest: false,
    colorMask: [true, true, true, true] as [boolean, boolean, boolean, boolean],
    program: initialProgram as unknown,
    vao: initialVao as unknown,
    arrayBuf: initialArrayBuf as unknown,
    uniformBuf: initialUniformBuf as unknown,
    indexedUbos: new Map<number, { buf: unknown; start: number; size: number }>([
      [2, { buf: initialIndexedUbo2, start: 256, size: 128 }],
    ]),
  };

  let pollsRemaining = options.parallelPolls ?? 0;
  const calls: string[] = [];
  const drawObservations: Array<{
    depthTest: boolean;
    depthMask: boolean;
    stencilTest: boolean;
    colorMask: [boolean, boolean, boolean, boolean];
    slot2Buf: unknown;
  }> = [];
  const cachedSyncGroups = new Map<number, string[]>();
  const deletedShaders: unknown[] = [];
  const deletedPrograms: unknown[] = [];
  const deletedBuffers: unknown[] = [];
  let nextId = 1;
  let boundProgramCount = 0;

  const gl = {
    VERTEX_SHADER,
    FRAGMENT_SHADER,
    LINK_STATUS,
    FRAMEBUFFER,
    RENDERBUFFER,
    RGBA8: 0x8058,
    COLOR_ATTACHMENT0: 0x8ce0,
    FRAMEBUFFER_COMPLETE,
    FRAMEBUFFER_BINDING,
    VIEWPORT,
    SCISSOR_BOX,
    SCISSOR_TEST,
    BLEND,
    CURRENT_PROGRAM,
    VERTEX_ARRAY_BINDING,
    ARRAY_BUFFER_BINDING,
    ARRAY_BUFFER,
    DEPTH_TEST,
    STENCIL_TEST,
    DEPTH_WRITEMASK,
    COLOR_WRITEMASK,
    UNIFORM_BUFFER,
    UNIFORM_BUFFER_BINDING,
    UNIFORM_BUFFER_START,
    UNIFORM_BUFFER_SIZE,
    STATIC_DRAW: 0x88e4,
    FLOAT: 0x1406,
    TRIANGLES,
    getExtension(name: string) {
      if (name === "KHR_parallel_shader_compile" && options.parallelPolls !== undefined) {
        return { COMPLETION_STATUS_KHR };
      }
      return null;
    },
    isContextLost: () => false,
    createShader: (type: number) => ({ id: nextId++, type }),
    shaderSource: (_shader: unknown, _src: string) => {},
    compileShader: (_shader: unknown) => {
      calls.push("compileShader");
    },
    deleteShader: (shader: unknown) => {
      deletedShaders.push(shader);
    },
    createProgram: () => ({ id: nextId++ }),
    attachShader: (_prog: unknown, _shader: unknown) => {},
    linkProgram: (_prog: unknown) => {
      calls.push("linkProgram");
    },
    deleteProgram: (prog: unknown) => {
      deletedPrograms.push(prog);
    },
    isProgram(prog: unknown) {
      return prog === state.program || !deletedPrograms.includes(prog);
    },
    getProgramParameter(_prog: unknown, pname: number) {
      if (pname === COMPLETION_STATUS_KHR) {
        calls.push("pollCompletion");
        if (pollsRemaining > 0) {
          pollsRemaining--;
          return false;
        }
        return true;
      }
      if (pname === LINK_STATUS) {
        calls.push("getLinkStatus");
        return true;
      }
      return 0;
    },
    createFramebuffer: () => (options.headlessNoFbo ? null : { id: "warmup-fbo" }),
    createRenderbuffer: () => (options.headlessNoFbo ? null : { id: "warmup-rb" }),
    bindFramebuffer: (_target: number, fbo: unknown) => {
      state.fbo = fbo;
    },
    bindRenderbuffer: () => {},
    renderbufferStorage: () => {},
    framebufferRenderbuffer: () => {},
    checkFramebufferStatus: () => FRAMEBUFFER_COMPLETE,
    createVertexArray: () => ({ id: "warmup-vao" }),
    bindVertexArray: (vao: unknown) => {
      state.vao = vao;
    },
    createBuffer: () => ({ id: `buf-${nextId++}` }),
    bindBuffer: (target: number, buf: unknown) => {
      if (target === ARRAY_BUFFER) state.arrayBuf = buf;
      if (target === UNIFORM_BUFFER) state.uniformBuf = buf;
    },
    bindBufferBase: (target: number, index: number, buf: unknown) => {
      if (target === UNIFORM_BUFFER) {
        state.indexedUbos.set(index, { buf, start: 0, size: 0 });
      }
    },
    bindBufferRange: (
      target: number,
      index: number,
      buf: unknown,
      offset: number,
      size: number,
    ) => {
      if (target === UNIFORM_BUFFER) {
        state.indexedUbos.set(index, { buf, start: offset, size });
      }
    },
    bufferData: () => {},
    enableVertexAttribArray: () => {},
    vertexAttribPointer: () => {},
    vertexAttribDivisor: () => {},
    viewport: (x: number, y: number, w: number, h: number) => {
      state.viewport = new Int32Array([x, y, w, h]);
      calls.push(`viewport:${x},${y},${w},${h}`);
    },
    scissor: (x: number, y: number, w: number, h: number) => {
      state.scissor = new Int32Array([x, y, w, h]);
      calls.push(`scissor:${x},${y},${w},${h}`);
    },
    enable: (cap: number) => {
      if (cap === SCISSOR_TEST) state.scissorTest = true;
      if (cap === BLEND) state.blend = true;
      if (cap === DEPTH_TEST) state.depthTest = true;
      if (cap === STENCIL_TEST) state.stencilTest = true;
    },
    disable: (cap: number) => {
      if (cap === SCISSOR_TEST) state.scissorTest = false;
      if (cap === BLEND) state.blend = false;
      if (cap === DEPTH_TEST) state.depthTest = false;
      if (cap === STENCIL_TEST) state.stencilTest = false;
    },
    isEnabled: (cap: number) => {
      if (cap === SCISSOR_TEST) return state.scissorTest;
      if (cap === BLEND) return state.blend;
      if (cap === DEPTH_TEST) return state.depthTest;
      if (cap === STENCIL_TEST) return state.stencilTest;
      return false;
    },
    depthMask: (flag: boolean) => {
      state.depthMask = flag;
    },
    colorMask: (r: boolean, g: boolean, b: boolean, a: boolean) => {
      state.colorMask = [r, g, b, a];
    },
    useProgram: (prog: unknown) => {
      if (prog && !gl.isProgram(prog)) throw new Error("Cannot bind a deleted GL program");
      state.program = prog;
    },
    drawArrays: (mode: number, first: number, count: number) => {
      calls.push(`drawArrays:${mode}:${first}:${count}`);
      drawObservations.push({
        depthTest: state.depthTest,
        depthMask: state.depthMask,
        stencilTest: state.stencilTest,
        colorMask: [...state.colorMask] as [boolean, boolean, boolean, boolean],
        slot2Buf: state.indexedUbos.get(2)?.buf ?? null,
      });
    },
    getParameter(pname: number) {
      if (pname === FRAMEBUFFER_BINDING) return state.fbo;
      if (pname === VIEWPORT) return state.viewport;
      if (pname === SCISSOR_BOX) return state.scissor;
      if (pname === CURRENT_PROGRAM) return state.program;
      if (pname === VERTEX_ARRAY_BINDING) return state.vao;
      if (pname === ARRAY_BUFFER_BINDING) return state.arrayBuf;
      if (pname === UNIFORM_BUFFER_BINDING) return state.uniformBuf;
      if (pname === DEPTH_WRITEMASK) return state.depthMask;
      if (pname === COLOR_WRITEMASK) return [...state.colorMask];
      return null;
    },
    getIndexedParameter(pname: number, index: number) {
      const entry = state.indexedUbos.get(index);
      if (pname === UNIFORM_BUFFER_BINDING) return entry?.buf ?? null;
      if (pname === UNIFORM_BUFFER_START) return entry?.start ?? 0;
      if (pname === UNIFORM_BUFFER_SIZE) return entry?.size ?? 0;
      return null;
    },
    deleteFramebuffer: () => {},
    deleteRenderbuffer: () => {},
    deleteVertexArray: () => {},
    deleteBuffer: (buf: unknown) => {
      deletedBuffers.push(buf);
    },
  };

  const programCache = new Map<number, unknown>();
  const renderer = {
    gl,
    context: { isLost: false },
    shader: {
      _programDataHash: Object.create(null) as Record<number, unknown>,
      bind(shader: Shader, skipSync?: boolean) {
        calls.push(`shader.bind:${Boolean(skipSync)}`);
        const key = shader.glProgram._key;
        if (!programCache.has(key)) {
          const vert = gl.createShader(VERTEX_SHADER);
          const frag = gl.createShader(FRAGMENT_SHADER);
          gl.shaderSource(vert, shader.glProgram.vertex ?? "");
          gl.compileShader(vert);
          gl.shaderSource(frag, shader.glProgram.fragment ?? "");
          gl.compileShader(frag);
          const prog = gl.createProgram();
          gl.attachShader(prog, vert);
          gl.attachShader(prog, frag);
          gl.linkProgram(prog);
          gl.getProgramParameter(prog, LINK_STATUS);
          shader.glProgram._attributeData = {
            aPosition: { location: 0, type: "vec2", size: 1 },
          } as never;
          programCache.set(key, prog);
          renderer.shader._programDataHash[key] = { program: prog };
          boundProgramCount++;
        }
        // Mirrors PixiJS GlShaderSystem.bind(): first bind with skipSync !== true freezes sync groups.
        if (!skipSync && !cachedSyncGroups.has(key)) {
          cachedSyncGroups.set(key, Object.keys(shader.groups ?? {}));
        }
        gl.useProgram(programCache.get(key));
      },
      resetState() {
        calls.push("shader.resetState");
      },
    },
    state: {
      stateId: 1,
      set(nextState: State) {
        calls.push("state.set");
        if (nextState) {
          state.blend = nextState.blend;
          state.depthTest = nextState.depthTest;
          state.depthMask = nextState.depthMask;
          this.stateId = nextState.data;
        }
      },
      resetState() {
        calls.push("state.resetState");
        // Mirrors PixiJS GlStateSystem.resetState(): calls forceState(defaultState)
        state.blend = true;
        state.depthTest = false;
        state.depthMask = false;
        this.stateId = 1;
      },
    },
    geometry: {
      resetState() {
        calls.push("geometry.resetState");
        // Mirrors PixiJS GlGeometrySystem.resetState(): unbinds VAO
        gl.bindVertexArray(null);
      },
    },
    buffer: {
      resetState() {
        calls.push("buffer.resetState");
      },
    },
    renderTarget: {
      resetState() {
        calls.push("renderTarget.resetState");
      },
    },
    texture: {
      resetState() {
        calls.push("texture.resetState");
      },
    },
  };

  return {
    gl: gl as unknown as WebGL2RenderingContext,
    renderer: renderer as unknown as WebGLRenderer,
    calls,
    state,
    drawObservations,
    cachedSyncGroups,
    deletedShaders,
    deletedPrograms,
    deletedBuffers,
    initial: {
      initialFbo,
      initialProgram,
      initialVao,
      initialArrayBuf,
      initialUniformBuf,
      initialIndexedUbo2,
    },
    getLinkedCount: () => boundProgramCount,
  };
}

test("WebGL2 warmup polls KHR_parallel_shader_compile non-blockingly, runs 1x1 draw, and restores all GL state", async () => {
  await withHeadlessDomAdapter(async () => {
    const mock = createMockWebGL2({ parallelPolls: 2 });
    const warmup = createWebGL2Warmup(mock.renderer, mock.gl);
    const drawable = makeDrawable();

    await warmup.compile(drawable);

    // Must poll COMPLETION_STATUS_KHR until true BEFORE querying LINK_STATUS, and link only once.
    const firstPoll = mock.calls.indexOf("pollCompletion");
    const linkStatusAt = mock.calls.indexOf("getLinkStatus");
    expect(firstPoll).toBeGreaterThanOrEqual(0);
    expect(linkStatusAt).toBeGreaterThan(firstPoll);
    expect(mock.calls.filter((c) => c === "pollCompletion")).toHaveLength(3);
    expect(mock.calls.filter((c) => c === "linkProgram")).toHaveLength(1);
    expect(mock.getLinkedCount()).toBe(1);

    // Must perform 1x1 viewport/scissor warmup draw and restore every prior GL state.
    expect(mock.calls).toContain("viewport:0,0,1,1");
    expect(mock.calls).toContain("scissor:0,0,1,1");
    expect(mock.calls).toContain("drawArrays:4:0:3");
    expect(mock.state.fbo).toBe(mock.initial.initialFbo);
    expect(Array.from(mock.state.viewport)).toEqual([10, 20, 800, 600]);
    expect(Array.from(mock.state.scissor)).toEqual([10, 20, 400, 300]);
    expect(mock.state.scissorTest).toBe(true);
    expect(mock.state.blend).toBe(true);
    expect(mock.state.program).toBe(mock.initial.initialProgram);
    expect(mock.state.vao).toBe(mock.initial.initialVao);
    expect(mock.state.arrayBuf).toBe(mock.initial.initialArrayBuf);

    warmup.dispose();
    drawable.geometry.destroy(true);
    drawable.shader.destroy();
  });
});

test("warmup releases a pending-deletion program when it loses its last binding", async () => {
  await withHeadlessDomAdapter(async () => {
    for (const parallelPolls of [undefined, 0]) {
      const mock = createMockWebGL2({ parallelPolls });
      const warmup = createWebGL2Warmup(mock.renderer, mock.gl);
      const drawable = makeDrawable();
      const current = mock.gl.getParameter(mock.gl.CURRENT_PROGRAM);
      mock.gl.deleteProgram(current);
      expect(mock.gl.isProgram(current)).toBe(true);
      await warmup.compile(drawable);
      expect(mock.gl.isProgram(current)).toBe(false);
      expect(mock.state.program).toBeNull();
      expect(mock.drawObservations).toHaveLength(1);
      warmup.dispose();
      drawable.geometry.destroy(true);
      drawable.shader.destroy();
    }
  });
});

test("WebGL2 warmup falls back smoothly when KHR_parallel_shader_compile or FBO is unavailable", async () => {
  await withHeadlessDomAdapter(async () => {
    // 1. No KHR_parallel_shader_compile extension, normal FBO
    const noExt = createMockWebGL2({});
    const w1 = createWebGL2Warmup(noExt.renderer, noExt.gl);
    const d1 = makeDrawable();
    await w1.compile(d1);
    expect(noExt.calls).not.toContain("pollCompletion");
    expect(noExt.calls).toContain("drawArrays:4:0:3");
    expect(noExt.state.fbo).toBe(noExt.initial.initialFbo);
    w1.dispose();
    d1.geometry.destroy(true);
    d1.shader.destroy();

    // 2. Headless / mock WebGL2 where createFramebuffer returns null
    const headless = createMockWebGL2({ headlessNoFbo: true });
    const w2 = createWebGL2Warmup(headless.renderer, headless.gl);
    const d2 = makeDrawable();
    await w2.compile(d2);
    expect(headless.calls).not.toContain("drawArrays:4:0:3");
    expect(headless.calls).toContain("shader.bind:true");
    w2.dispose();
    d2.geometry.destroy(true);
    d2.shader.destroy();
  });
});

test("WebGL2 warmup uses skipSync so runtime groups[100] are not stripped, and binds/restores active UBOs", async () => {
  await withHeadlessDomAdapter(async () => {
    const mock = createMockWebGL2({});
    const warmup = createWebGL2Warmup(mock.renderer, mock.gl);
    const drawable = makeDrawable();
    (
      drawable.shader.glProgram as unknown as {
        _uniformBlockData: Record<
          string,
          { name: string; index: number; binding: number; size: number }
        >;
      }
    )._uniformBlockData = {
      uBlock: { name: "uBlock", index: 0, binding: 2, size: 512 },
    };

    await warmup.compile(drawable);

    // Must never freeze _shaderSyncFunctions during warmup (skipSync = true)
    expect(mock.cachedSyncGroups.has(drawable.shader.glProgram._key)).toBe(false);
    // Simulate runtime pipeline attaching globalUniforms at group 100 before real draw
    drawable.shader.groups[100] = {} as never;
    mock.renderer.shader.bind(drawable.shader, false);
    expect(mock.cachedSyncGroups.get(drawable.shader.glProgram._key)).toContain("100");

    // Must have bound a non-null warmup UBO to slot 2 during drawArrays, then restored slot 2 & generic binding
    expect(mock.drawObservations).toHaveLength(1);
    const warmupUbo = mock.drawObservations[0]!.slot2Buf;
    expect(warmupUbo).toBeTruthy();
    expect(warmupUbo).not.toBe(mock.initial.initialIndexedUbo2);
    expect(mock.state.indexedUbos.get(2)).toEqual({
      buf: mock.initial.initialIndexedUbo2,
      start: 256,
      size: 128,
    });
    expect(mock.state.uniformBuf).toBe(mock.initial.initialUniformBuf);

    warmup.dispose();
    expect(mock.deletedBuffers).toContain(warmupUbo);
    drawable.geometry.destroy(true);
    drawable.shader.destroy();
  });
});

test("WebGL2 warmup isolates depth/stencil/colorMask during draw and preserves caller VAO and GL/stateId across Pixi resetState", async () => {
  await withHeadlessDomAdapter(async () => {
    const mock = createMockWebGL2({});
    const warmup = createWebGL2Warmup(mock.renderer, mock.gl);
    const drawable = makeDrawable();
    drawable.state.depthTest = true;

    // Non-default caller GL state prior to compile
    mock.state.blend = false;
    mock.state.depthTest = true;
    mock.state.depthMask = true;
    mock.state.stencilTest = true;
    mock.state.colorMask = [false, true, false, true];

    await warmup.compile(drawable);

    // During the 1x1 warmup draw, depth/stencil are off and all color channels are writable
    expect(mock.drawObservations).toHaveLength(1);
    expect(mock.drawObservations[0]).toMatchObject({
      depthTest: false,
      depthMask: false,
      stencilTest: false,
      colorMask: [true, true, true, true],
    });

    // After compile returns, caller VAO and all GL states survive renderer.*.resetState()
    expect(mock.state.vao).toBe(mock.initial.initialVao);
    expect(mock.state.blend).toBe(false);
    expect(mock.state.depthTest).toBe(true);
    expect(mock.state.depthMask).toBe(true);
    expect(mock.state.stencilTest).toBe(true);
    expect(mock.state.colorMask).toEqual([false, true, false, true]);

    // Pixi GlStateSystem shadow stateId must reflect the non-default restored GL flags (valid 6-bit mask, not default 1)
    const stateSys = mock.renderer.state as unknown as { stateId: number };
    expect(stateSys.stateId).not.toBe(1);
    expect(stateSys.stateId & ~0x3f).toBe(0);
    expect(Boolean(stateSys.stateId & (1 << 0))).toBe(false);
    expect(Boolean(stateSys.stateId & (1 << 3))).toBe(true);
    expect(Boolean(stateSys.stateId & (1 << 5))).toBe(true);

    warmup.dispose();
    drawable.geometry.destroy(true);
    drawable.shader.destroy();
  });
});

test("restored WebGL2 contexts never adopt or delete a previous context's pending program", async () => {
  await withHeadlessDomAdapter(async () => {
    const mock = createMockWebGL2({ parallelPolls: 2 });
    const warmup = createWebGL2Warmup(mock.renderer, mock.gl);
    const drawable = makeDrawable();

    const pending = warmup.compile(drawable);
    warmup.contextChange();
    await pending;

    const hash = (mock.renderer.shader as unknown as { _programDataHash: Record<number, unknown> })
      ._programDataHash;
    expect(hash[drawable.shader.glProgram._key]).toBeUndefined();
    expect(mock.calls).not.toContain("drawArrays:4:0:3");
    expect(mock.deletedPrograms).toHaveLength(0);
    expect(mock.deletedShaders).toHaveLength(0);

    // Subsequent compile after reset proceeds cleanly on the new generation
    const nextDrawable = makeDrawable();
    await warmup.compile(nextDrawable);
    expect(mock.calls).toContain("drawArrays:4:0:3");

    warmup.dispose();
    drawable.geometry.destroy(true);
    drawable.shader.destroy();
    nextDrawable.geometry.destroy(true);
    nextDrawable.shader.destroy();
  });
});

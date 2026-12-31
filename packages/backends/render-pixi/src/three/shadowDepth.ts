import type { PhysicalResourceLedger } from "@takten/render";
import {
  type DepthTexture,
  GreaterEqualCompare,
  LessEqualCompare,
  LinearFilter,
  RenderTarget,
  WebGLRenderer,
  WebGLRenderTarget,
  type Material,
} from "three";
import type { Renderer } from "three/webgpu";
import { WebGLContextLost } from "../device";
import { spatialDepthTexture } from "./depth";

type DepthDevice = WebGLRenderer | Renderer;

/** r188 exposes the same externally managed framebuffer entry point used by WebXR. */
interface ExternalFramebuffer {
  setRenderTargetFramebuffer(target: WebGLRenderTarget, framebuffer: WebGLFramebuffer): void;
}

function allocationError(gl: WebGL2RenderingContext, message: string): never {
  if (gl.isContextLost())
    throw new WebGLContextLost("WebGL2 context lost during shadow atlas allocation");
  throw new Error("[render-pixi] " + message);
}

export class ShadowDepth {
  readonly target: RenderTarget;
  readonly texture: DepthTexture;
  readonly bytes: number;
  private allocation?: number;
  private framebuffer?: WebGLFramebuffer;
  private renderer?: WebGLRenderer;
  private storage?: WebGLTexture;
  private raw?: WebGLSampler;
  private comparison?: WebGLSampler;
  private unit = 0;
  private readonly programs = new WeakSet<WebGLProgram>();

  constructor(
    readonly side: number,
    gpu: boolean,
    reversed: boolean,
    private readonly owner: "spatial.shadow.atlas" | "spatial.shadow.static",
    private readonly ledger?: PhysicalResourceLedger,
  ) {
    this.bytes = side * side * 4;
    const texture = spatialDepthTexture(side, side, reversed);
    this.texture = texture;
    texture.compareFunction = reversed ? GreaterEqualCompare : LessEqualCompare;
    texture.magFilter = texture.minFilter = LinearFilter;
    // The GL target's color descriptor stays unallocated. Only depth is attached.
    this.target = gpu
      ? new RenderTarget(side, side, { count: 0, depthTexture: texture })
      : new WebGLRenderTarget(side, side, { depthTexture: texture });
    this.target.scissorTest = true;
  }

  init(renderer: DepthDevice) {
    if (renderer instanceof WebGLRenderer && !this.framebuffer) {
      const gl = renderer.getContext() as WebGL2RenderingContext;
      this.texture.needsUpdate = true;
      renderer.initTexture(this.texture);
      const { __webglTexture: storage } = renderer.properties.get(this.texture) as {
        __webglTexture?: WebGLTexture;
      };
      this.renderer = renderer;
      if (!storage) allocationError(gl, "missing shadow depth storage");
      const framebuffer = gl.createFramebuffer();
      if (!framebuffer) allocationError(gl, "cannot allocate shadow depth framebuffer");
      this.framebuffer = framebuffer;
      this.storage = storage;
      const target = this.target as WebGLRenderTarget;
      (renderer as WebGLRenderer & ExternalFramebuffer).setRenderTargetFramebuffer(
        target,
        framebuffer,
      );
      renderer.setRenderTarget(target);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, storage, 0);
      gl.drawBuffers([gl.NONE]);
      gl.readBuffer(gl.NONE);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
        allocationError(gl, "incomplete shadow depth framebuffer");
    }
    this.track();
  }

  get readFramebuffer() {
    return this.framebuffer!;
  }

  track() {
    if (this.ledger?.tracking && !this.ledger.isLive(this.allocation))
      this.allocation = this.ledger.create({
        resourceClass: "target",
        owner: this.owner,
        pass: "world3D",
        bytes: this.bytes,
      });
  }

  /** Only PCSS needs two sampling modes. Reserve two combined units above the
   * material allocator, leaving the last unit for Three's internal uploads. */
  bindSamplers() {
    const renderer = this.renderer!;
    const gl = renderer.getContext() as WebGL2RenderingContext;
    if (!this.raw) {
      const raw = gl.createSampler();
      const comparison = gl.createSampler();
      if (!raw || !comparison) {
        gl.deleteSampler(raw);
        gl.deleteSampler(comparison);
        allocationError(gl, "cannot allocate shadow atlas samplers");
      }
      this.raw = raw;
      this.comparison = comparison;
      this.unit = gl.getParameter(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS) - 3;
      for (const sampler of [comparison, raw]) {
        gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        const filter = sampler === raw ? gl.NEAREST : gl.LINEAR;
        gl.samplerParameteri(sampler, gl.TEXTURE_MIN_FILTER, filter);
        gl.samplerParameteri(sampler, gl.TEXTURE_MAG_FILTER, filter);
      }
      gl.samplerParameteri(comparison, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
      gl.samplerParameteri(
        comparison,
        gl.TEXTURE_COMPARE_FUNC,
        this.texture.compareFunction === GreaterEqualCompare ? gl.GEQUAL : gl.LEQUAL,
      );
    }
    renderer.state.bindTexture(gl.TEXTURE_2D, this.storage!, gl.TEXTURE0 + this.unit);
    renderer.state.bindTexture(gl.TEXTURE_2D, this.storage!, gl.TEXTURE0 + this.unit + 1);
    // The next target initialization binds attachments on the current unit.
    renderer.state.activeTexture(gl.TEXTURE0 + this.unit + 2);
    gl.bindSampler(this.unit, this.comparison!);
    gl.bindSampler(this.unit + 1, this.raw);
  }

  /** The material uniform upload runs with the linked program already active. */
  bindProgram(material: Material) {
    const renderer = this.renderer!;
    const { currentProgram } = renderer.properties.get(material) as {
      currentProgram: { program: WebGLProgram };
    };
    const { program } = currentProgram;
    if (this.programs.has(program)) return;
    const gl = renderer.getContext();
    gl.uniform1i(gl.getUniformLocation(program, "tkShadowComparison"), this.unit);
    gl.uniform1i(gl.getUniformLocation(program, "tkShadowDepth"), this.unit + 1);
    this.programs.add(program);
  }

  unbindSamplers() {
    const gl = this.renderer!.getContext() as WebGL2RenderingContext;
    gl.bindSampler(this.unit, null);
    gl.bindSampler(this.unit + 1, null);
  }

  dispose() {
    if (this.allocation !== undefined) this.ledger!.release(this.allocation);
    if (this.renderer) {
      const gl = this.renderer.getContext() as WebGL2RenderingContext;
      if (this.framebuffer) gl.deleteFramebuffer(this.framebuffer);
      if (this.raw) gl.deleteSampler(this.raw);
      if (this.comparison) gl.deleteSampler(this.comparison);
      this.renderer.properties.remove(this.target);
      this.texture.dispose();
    }
    this.target.dispose();
  }
}

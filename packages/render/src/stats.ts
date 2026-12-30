/** What one frame cost. All 0 while nobody collects, and in the headless backend. */
export interface RenderStats {
  /** Draw calls. */
  draws: number;
  /** Subset of draws whose vertex and instance counts reside on the device. */
  indirectDraws?: number;
  /** Direct draws only. Vertices or indices multiplied by instances. */
  vertices: number;
  /** Stretches of drawing into one target. Phones load and store the whole target for each. */
  passes: number;
  /** Times a target was bound, also to clear, read or resolve it. */
  targetSwitches: number;
  /** Changes of the stencil test or the scissor rectangle, which is how masks are drawn. */
  maskSwitches: number;
  /** Vertices, indices, images and glyphs sent to the GPU. */
  uploadBytes: number;
  /** Transfers whose source image was identified by the asset loader. */
  textureUploads?: readonly {
    readonly owner: string;
    readonly bytes: number;
    readonly id: number;
  }[];
  /** Memory of images on the GPU, without what the driver adds to it. */
  textureBytes: number;
  /** Memory of the textures that are drawn into, without depth and stencil. The canvas is not one of them. */
  targetBytes: number;
  /** Shader programs linked; each one can make the frame late. */
  programsCompiled: number;
  /** Display objects in view, and those left out because no view shows their place. */
  drawn: number;
  culled: number;
}

export const emptyStats = (): RenderStats => ({
  draws: 0,
  vertices: 0,
  passes: 0,
  targetSwitches: 0,
  maskSwitches: 0,
  uploadBytes: 0,
  textureUploads: undefined,
  textureBytes: 0,
  targetBytes: 0,
  programsCompiled: 0,
  drawn: 0,
  culled: 0,
});

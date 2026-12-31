import type { FluidVolumeBinding, FluidRecovery } from "@takten/particles";
import { ClampToEdgeWrapping, ExternalTexture, HalfFloatType, LinearFilter } from "three";
import { allocateField } from "./compute";
import type { VolumeGrid } from "./volumeView";

// Three r188 uses ExternalTexture for borrowed ownership and is3DTexture for the WGSL binding.
class ExternalVolumeTexture extends ExternalTexture {
  readonly is3DTexture = true;
  readonly wrapR = ClampToEdgeWrapping;
}

function deviceBytes(resource: GPUBuffer | GPUTexture) {
  return "size" in resource
    ? resource.size
    : resource.width * resource.height * resource.depthOrArrayLayers * 8;
}

export function computeGrid(device: GPUDevice, binding: FluidVolumeBinding): VolumeGrid {
  const owned: (GPUTexture | GPUBuffer)[] = [];
  function release() {
    for (const resource of owned) resource.destroy();
    owned.length = 0;
  }
  try {
    const { field, advance } = allocateField(device, binding.plan, owned, () => owned.length > 0);
    const texture = new ExternalVolumeTexture(field.material);
    texture.generateMipmaps = false;
    texture.minFilter = texture.magFilter = LinearFilter;
    texture.type = HalfFloatType;
    let previous: FluidVolumeBinding["published"];
    let ids: number[] | undefined;
    return {
      texture,
      bytes: owned.reduce((sum, resource) => sum + deviceBytes(resource), 0),
      update(ledger) {
        if (ledger?.tracking && !ledger.isLive(ids?.[0]))
          ids = owned.map((resource) =>
            ledger.create({
              owner: "spatial.volume." + resource.label,
              resourceClass: "size" in resource ? "buffer" : "texture",
              bytes: deviceBytes(resource),
            }),
          );
        const { tick, source, options, published } = binding;
        if (!source) return;
        const { revision } = source;
        if (previous?.revision === revision && previous.tick === tick) return;
        let reason: FluidRecovery["reason"] | undefined;
        if (published && published.revision !== revision) reason = "source";
        else if (published && !previous) reason = "device";
        else if (previous && tick < previous.tick) reason = "seek";
        let from = reason ? 0 : (previous?.tick ?? 0);
        const reset = tick - from > options.maxSteps;
        if (reset) {
          if (options.onOverflow === "error")
            throw new RangeError(
              "volume: missing ticks " +
                (from + 1) +
                " through " +
                tick +
                " exceed " +
                options.maxSteps +
                " steps",
            );
          reason ??= "gap";
          from = tick - 1;
        }
        for (let i = from + 1; i <= tick; i++) {
          advance(source.injection(i), !!reason && i === from + 1);
        }
        if (reason)
          binding.recovery = {
            reason,
            action: reset ? "reset" : "reconstruct",
            revision,
            tick,
            steps: tick - from,
          };
        binding.published = previous = { tick, revision };
      },
      dispose(ledger) {
        texture.dispose();
        texture.sourceTexture = null;
        release();
        if (ids) for (const id of ids) ledger?.release(id);
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}

import { bakeFingerprint, cachedBake } from "@takten/build/bakes";
import { lightProbeVersion } from "@takten/graphics3d";
import { toolVersion } from "../cache";
import { prepareLightProbeBake, type LightProbeBake3D } from "./probeBake";

function fingerprint(input: unknown) {
  // Hash exact typed views, including their element type. Shared GLB maps may occur on many meshes.
  const arrays = new Map<ArrayBufferView, string>();
  return bakeFingerprint(
    JSON.stringify(input, (field, value: unknown) => {
      if (typeof value === "number" && !Number.isFinite(value))
        throw new Error("light probe bake: non-finite " + field);
      if (!ArrayBuffer.isView(value)) return value;
      let hash = arrays.get(value);
      if (!hash) {
        hash = bakeFingerprint(value);
        arrays.set(value, hash);
      }
      return hash;
    }),
  );
}

function floats(bytes: Uint8Array) {
  // The host's deserializer can return a byte view into an unaligned cache entry.
  if (bytes.byteOffset % 8) bytes = Uint8Array.from(bytes);
  return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
}

/** Reuse a complete bake first. Changing only stationary emitters reuses the primary ray capture. */
export async function cachedLightProbeVolume(
  root: string,
  input: LightProbeBake3D,
  signal?: AbortSignal,
): Promise<{ bytes: Uint8Array; geometryHit: boolean; lightingHit: boolean }> {
  signal?.throwIfAborted();
  // Keep cache publication under its lease while the host services edits and cancellation.
  async function finish<T>(work: Generator<void, T>) {
    let step = work.next();
    while (!step.done) {
      if (signal) {
        await Bun.sleep(1);
        signal.throwIfAborted();
      }
      step = work.next();
    }
    return step.value;
  }
  // Keep the bytes pinned to their cache key while another producer holds the lease.
  const snapshot = structuredClone(input);
  const { lights, ...geometry } = snapshot;
  const tools = [
    "@takten/media",
    "@takten/graphics3d",
    "@takten/math",
    "@gltf-transform/core",
    "@gltf-transform/extensions",
    "sharp",
    "three",
    "three-mesh-bvh",
  ];
  const scene = bakeFingerprint(
    "TKPV" + lightProbeVersion,
    ...tools.map(toolVersion),
    fingerprint(geometry),
  );
  let geometryHit = true;
  const result = await cachedBake(
    root,
    {
      name: "light-probes.irradiance",
      inputs: [scene, fingerprint(lights)],
      signal,
    },
    async () => {
      const bake = prepareLightProbeBake(snapshot);
      const capture = await cachedBake(
        root,
        {
          name: "light-probes.surfaces",
          inputs: [scene],
          signal,
        },
        async () => {
          const { data, hits } = await finish(bake.capture());
          return {
            data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
            hits: new Uint8Array(hits.buffer, hits.byteOffset, hits.byteLength),
          };
        },
      );
      geometryHit = capture.hit;
      signal?.throwIfAborted();
      return {
        bytes: await finish(
          bake.integrate({
            data: floats(capture.outputs.data),
            hits: floats(capture.outputs.hits),
          }),
        ),
      };
    },
  );
  return { bytes: result.outputs.bytes, geometryHit, lightingHit: result.hit };
}

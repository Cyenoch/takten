import { evaluateVoxel, voxelTopology, type VoxelDocument, type VoxelGrid } from "@takten/voxel";
import { meshVoxelSurface } from "@takten/voxel/mesh";

// The browser and the worker resolve the same content-addressed module.
export const workerUrl = import.meta.url;
export type Surface = Pick<
  ReturnType<typeof meshVoxelSurface>,
  "positions" | "indices" | "triangles"
>;
function cleanup(before: VoxelGrid, after: VoxelGrid) {
  const previous = voxelTopology(before, 0, 0);
  const next = voxelTopology(after, 0, 0);
  const lost = Object.keys(previous.facesByOwner).filter(
    (id) => !Object.hasOwn(next.facesByOwner, id),
  );
  const key = (pair: { a: string; b: string }) => pair.a + "/" + pair.b;
  const contacts = new Set(previous.contacts.map(key));
  return {
    lost,
    faces: [previous.faces, next.faces],
    components: [previous.componentCount, next.componentCount],
    cavities: [previous.cavityCount, next.cavityCount],
    contacts: next.contacts.map(key).filter((pair) => !contacts.has(pair)),
  };
}
export type Cleanup = ReturnType<typeof cleanup>;
export type Topology = ReturnType<typeof voxelTopology>;
export type Request =
  | { kind: "evaluate"; doc: VoxelDocument }
  | { kind: "cleanup"; before: VoxelGrid; after: VoxelGrid }
  | { kind: "surface"; grid: VoxelGrid }
  | { kind: "topology"; grid: VoxelGrid; start: number };
export type Response =
  | { grid: Omit<VoxelGrid, "doc"> }
  | { cleanup: Cleanup }
  | { surface: Surface }
  | { error: string }
  | { topology: Topology };
if (typeof document === "undefined") {
  self.onmessage = ({ data }: MessageEvent<Request>) => {
    try {
      if (data.kind === "evaluate") {
        const { cells, owners, writers, operations, swatches } = evaluateVoxel(data.doc);
        self.postMessage(
          { grid: { cells, owners, writers, operations, swatches } } satisfies Response,
          {
            transfer: [cells.buffer, owners.buffer, writers.buffer],
          },
        );
        return;
      }
      if (data.kind === "cleanup") {
        self.postMessage({ cleanup: cleanup(data.before, data.after) } satisfies Response);
        return;
      }
      if (data.kind === "topology") {
        self.postMessage({ topology: voxelTopology(data.grid, data.start, 12) } satisfies Response);
        return;
      }
      const { positions, indices, triangles } = meshVoxelSurface(data.grid);
      self.postMessage({ surface: { positions, indices, triangles } } satisfies Response, {
        transfer: [positions.buffer, indices.buffer],
      });
    } catch (error) {
      self.postMessage({
        error: error instanceof Error ? error.message : String(error),
      } satisfies Response);
    }
  };
}

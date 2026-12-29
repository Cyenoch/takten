import {
  CanvasTexture,
  DoubleSide,
  LinearFilter,
  Mesh,
  MeshBasicMaterial,
  SRGBColorSpace,
} from "three";
import type { TerrainStroke } from "@takten/graphics3d/authoring";

const size = 256;
const edge = 108;

/** Terrain UVs are local X/Z metres, including at every detail level. Share the exact
 * displayed geometry so the brush follows slopes, morphs and the cropped tile perimeter. */
export function terrainCursor(surface: Mesh, shape: TerrainStroke["shape"], color?: number) {
  const image = document.createElement("canvas");
  image.width = image.height = size;
  const ctx = image.getContext("2d");
  if (!ctx) throw new Error("Terrain cursor requires a 2D canvas");
  ctx.translate(size / 2, size / 2);
  if (shape === "square") ctx.rect(-edge, -edge, 2 * edge, 2 * edge);
  else ctx.arc(0, 0, edge, 0, Math.PI * 2);
  ctx.fillStyle =
    color === undefined ? "#ffdf5724" : "#" + color.toString(16).padStart(6, "0") + "42";
  ctx.fill();
  ctx.moveTo(9, 0);
  ctx.arc(0, 0, 9, 0, Math.PI * 2);
  ctx.strokeStyle = "#17212bd9";
  ctx.lineWidth = 16;
  ctx.stroke();
  ctx.strokeStyle = "white";
  ctx.lineWidth = 7;
  ctx.stroke();

  const map = new CanvasTexture(image);
  map.colorSpace = SRGBColorSpace;
  map.minFilter = LinearFilter;
  map.generateMipmaps = false;
  const material = new MeshBasicMaterial({
    map,
    transparent: true,
    side: DoubleSide,
    forceSinglePass: true,
    depthWrite: false,
    toneMapped: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  const mesh = new Mesh(surface.geometry, material);
  mesh.matrixAutoUpdate = false;
  mesh.renderOrder = 998;
  return {
    mesh,
    shape,
    color,
    place(tile: Mesh, point: { x: number; z: number }, radius: number) {
      const scale = edge / (size * radius);
      map.repeat.setScalar(scale);
      map.offset.set(0.5 - point.x * scale, 0.5 - point.z * scale);
      mesh.geometry = tile.geometry;
      mesh.morphTargetInfluences = tile.morphTargetInfluences;
      mesh.matrix.copy(tile.matrixWorld);
      mesh.frustumCulled = tile.frustumCulled;
    },
    dispose() {
      mesh.removeFromParent();
      material.dispose();
      map.dispose();
    },
  };
}

import type { ModelSurface, ModelSurfaceLocation, ModelSurfacePoint } from "@takten/render";

/** A renderer supplies immutable geometry at one pose, in original primitive order. */
export interface ModelSurfacePart3D {
  readonly primitive: number;
  readonly instance: number;
  readonly triangles: number;
  area(triangle: number): number;
  point(triangle: number, u: number, v: number): ModelSurfacePoint;
}

function upperBound(values: ArrayLike<number>, value: number) {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (values[mid]! <= value) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** Build one distribution across all selected primitives and imported instances. */
export function createModelSurface3D(
  binding: string,
  generation: symbol,
  parts: readonly ModelSurfacePart3D[],
  weights?: ArrayLike<number>,
): ModelSurface {
  const count = parts.reduce((sum, part) => sum + part.triangles, 0);
  if (weights && weights.length !== count)
    throw new Error(`${binding}: expected ${count} triangle weights, got ${weights.length}`);
  const cumulative = new Float64Array(count);
  const starts: number[] = [];
  const instances: ModelSurfacePart3D[][] = [];
  let total = 0;
  let index = 0;
  for (const part of parts) {
    const copies = (instances[part.primitive] ??= []);
    copies[part.instance] = part;
    starts.push(index);
    for (let face = 0; face < part.triangles; face++) {
      const weight = weights ? weights[index]! : 1;
      if (!Number.isFinite(weight) || weight < 0)
        throw new Error(`${binding}: invalid weight at triangle ${index}`);
      total += part.area(face) * weight;
      cumulative[index++] = total;
    }
  }
  if (!(total > 0 && Number.isFinite(total)))
    throw new Error(`${binding}: expected a finite, positive weighted area`);

  function attach(face: number, u: number, v: number): ModelSurfaceLocation {
    if (!(face >= 0 && face < 1 && u >= 0 && u < 1 && v >= 0 && v < 1))
      throw new Error(`${binding}: expected three samples in [0, 1)`);
    const faceIndex = upperBound(cumulative, face * total);
    const part = upperBound(starts, faceIndex) - 1;
    const { primitive, instance } = parts[part]!;
    if (u + v > 1) {
      u = 1 - u;
      v = 1 - v;
    }
    return { generation, primitive, instance, triangle: faceIndex - starts[part]!, u, v };
  }

  function at(location: ModelSurfaceLocation): ModelSurfacePoint {
    const { primitive, instance, triangle, u, v } = location;
    if (location.generation !== generation) throw new Error(`${binding}: stale surface location`);
    const part = instances[primitive]?.[instance];
    if (
      !part ||
      !Number.isInteger(triangle) ||
      triangle < 0 ||
      triangle >= part.triangles ||
      !(u >= 0 && v >= 0 && u + v <= 1)
    )
      throw new Error(
        `${binding}: invalid location on primitive ${primitive} instance ${instance} triangle ${triangle}`,
      );
    if (!part.area(triangle))
      throw new Error(`${binding}: zero area on primitive ${primitive} triangle ${triangle}`);
    return part.point(triangle, u, v);
  }

  return { generation, attach, at, detach: (face, u, v) => at(attach(face, u, v)) };
}

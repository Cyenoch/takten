import type { Vec3 } from "./affine3d";

function outsideSlab(start: number, travel: number, extent: number) {
  return (
    (start > extent && -travel < start - extent) || (start < -extent && travel < -extent - start)
  );
}

/**
 * First solid contact in metres with a Y-axis capsule, including both ends of the ray.
 * The two sphere centres are halfHeight above and below center. Zero gives a sphere.
 */
export function rayCapsuleDistance3D(
  origin: Readonly<Vec3>,
  direction: Readonly<Vec3>,
  metres: number,
  center: Readonly<Vec3>,
  radius: number,
  halfHeight: number,
): number | undefined {
  if (!Number.isFinite(metres) || metres < 0)
    throw new RangeError("ray range must be finite and nonnegative");
  if (!Number.isFinite(radius) || radius <= 0)
    throw new RangeError("capsule radius must be finite and positive");
  if (!Number.isFinite(halfHeight) || halfHeight < 0)
    throw new RangeError("capsule halfHeight must be finite and nonnegative");
  const x = origin.x - center.x;
  const y = origin.y - center.y;
  const z = origin.z - center.z;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    throw new RangeError("ray origin and capsule center must be finite");
  }

  // Scale before computing the norm so even very small or large directions work.
  const scale = Math.max(Math.abs(direction.x), Math.abs(direction.y), Math.abs(direction.z));
  if (!Number.isFinite(scale) || !scale)
    throw new RangeError("ray direction must be finite and nonzero");
  const dx = direction.x / scale;
  const dy = direction.y / scale;
  const dz = direction.z / scale;
  const horizontal = dx * dx + dz * dz;
  const lengthSq = horizontal + dy * dy;
  const length = Math.sqrt(lengthSq);
  const limit = metres / length;
  if (
    outsideSlab(x, dx * limit, radius) ||
    outsideSlab(y, dy * limit, radius + halfHeight) ||
    outsideSlab(z, dz * limit, radius)
  )
    return;

  const radiusSq = radius * radius;
  const radialSq = x * x + z * z;
  const beyond = Math.max(0, Math.abs(y) - halfHeight);
  if (radialSq + beyond * beyond <= radiusSq) return 0;

  // The first entry into the infinite cylinder determines which cap is reachable.
  // Cross products avoid subtracting two large, nearly equal squared distances.
  const crossY = z * dx - x * dz;
  let entryY = y;
  if (halfHeight > 0 && radialSq > radiusSq) {
    if (!horizontal) return;
    const discriminant = horizontal * radiusSq - crossY * crossY;
    if (discriminant < 0) return;
    const entry = (-(x * dx + z * dz) - Math.sqrt(discriminant)) / horizontal;
    if (entry < 0 || entry > limit) return;
    entryY = y + dy * entry;
    if (Math.abs(entryY) <= halfHeight) return entry * length;
  }

  const offsetY = entryY < 0 ? y + halfHeight : y - halfHeight;
  const crossX = offsetY * dz - z * dy;
  const crossZ = x * dy - offsetY * dx;
  const discriminant = lengthSq * radiusSq - (crossX * crossX + crossY * crossY + crossZ * crossZ);
  if (discriminant < 0) return;
  const dot = x * dx + offsetY * dy + z * dz;
  const distance = (-dot - Math.sqrt(discriminant)) / length;
  return distance >= 0 && distance <= metres ? distance : undefined;
}

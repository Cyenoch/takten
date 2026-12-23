import type { AnyAppBuilder, Capabilities } from "@takten/core";
import { geometryDifference3D, Physics3D } from "@takten/physics3d";

type Catalog = NonNullable<Capabilities["geometry3D"]>;

export function checkPhysicsGeometry(
  target: string,
  entry: string,
  authored: Catalog | undefined,
  configured: Catalog,
) {
  const expected = authored ?? { fingerprint: "", names: [] };
  const index = geometryDifference3D(expected, configured);
  if (index === -1) return;
  const label = (name?: string) => (name === undefined ? "(missing)" : JSON.stringify(name));
  throw new Error(
    `[build] ${target}: collision geometry mismatch at index ${index} between src/authoring.ts ${label(expected.names[index])} and ${entry} ${label(configured.names[index])}. Use the same geometryCatalog3D in physics3dAuthoring and physics3dPlugin.`,
  );
}

/** Headless runs use their actual builder, including any test-specific configuration. */
export function headlessGeometryCheck(entry: string, authored?: Catalog) {
  return (builder: AnyAppBuilder) => {
    if (!builder.has("physics3d")) return;
    const error = builder.checkCapabilities();
    if (error) throw error;
    const configured = builder.serviceCapabilities(Physics3D)?.geometry3D;
    if (configured) checkPhysicsGeometry("headless", entry, authored, configured);
  };
}
